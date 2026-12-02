import { Injectable, Logger } from '@nestjs/common';
import Anthropic from '@anthropic-ai/sdk';
import * as fs from 'fs';
import * as path from 'path';
import { SettingsService } from '../settings/settings.service';
import type { Currency } from './currency.service';
import { reconcileInvoiceAmounts } from './invoice-amounts.util';

// Mime types Claude vision can read directly.
const SUPPORTED_IMAGE_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const SUPPORTED_PDF_MIMES = ['application/pdf'];

// What the AI returns — same shape as ParsedInvoice so callers can
// drop it in as a replacement.
export interface AIExtractedInvoice {
  supplier: string | null;
  invoiceNumber: string | null;
  invoiceDate: Date | null;
  total: number | null;
  subtotal: number | null;
  vat: number | null;
  currency: Currency;
  confidence: number;        // 0..1, AI's self-reported confidence
  rawText: string;           // full JSON response, stored for audit
  fieldsFound: {
    supplier: boolean;
    invoiceNumber: boolean;
    invoiceDate: boolean;
    total: boolean;
    vat: boolean;
  };
}

// Instructions the AI gets every call. Designed for JSON-only output
// so we never have to strip markdown fences or chatty preambles.
//
// Optimised for the wide variety of South African business documents
// we receive: digital invoices (Stripe/Xero/QuickBooks), thermal till
// slips (Pick n Pay/Shoprite/Checkers/Spar), fuel slips (Engen/Shell/
// BP/Total/Sasol), restaurant bills, toll-plaza receipts, handwritten
// spaza notes, and forex purchase invoices.
const SYSTEM_PROMPT = `You extract structured fields from invoices and receipts. Return ONLY a JSON object — no markdown fences, no commentary.

Output schema:
{
  "supplier": string | null,
  "invoiceNumber": string | null,
  "invoiceDate": string | null,           // ISO YYYY-MM-DD
  "total": number | null,                 // the final amount due/paid
  "subtotal": number | null,
  "vat": number | null,
  "currency": "ZAR" | "USD" | "GBP" | "EUR" | "CNY" | "JPY" | "SAR" | "AED" | "AUD" | "CAD" | "INR",
  "confidence": number                    // 0..1, your honest confidence
}

## Document-type guidance

This input could be ANY of the following. Adapt accordingly:

**Digital invoices** (Stripe, Xero, QuickBooks, Sage, etc.)
- Supplier is in the sender block, NOT the "Bill to" recipient.
- Invoice number labelled clearly. Look for "Invoice number", "Invoice #", "Tax Invoice #".

**Garage / fuel slips** (Engen, Shell, BP, Total, Sasol, Caltex)
- Supplier = brand + station name if visible (e.g. "Engen Bryanston" → "Engen Bryanston", or just "Engen" if location absent).
- Total = the "TOTAL" or "AMOUNT" line, NOT the per-litre rate. Ignore "PUMP", "LITRES", "RATE".
- Invoice/receipt number = transaction or auth code. Skip pump numbers.

**Restaurant / cafe bills**
- Supplier = restaurant name (top of receipt).
- Total = "TOTAL" / "AMOUNT DUE" / "GRAND TOTAL". If a tip line exists and an INCLUSIVE total is shown, use the inclusive total. Otherwise the pre-tip total.
- Skip "Table", "Server", "Guests" — these aren't fields you need.

**Toll booth receipts** (SANRAL, Bake's, Tugela, Mooi, etc.)
- Supplier = plaza name (e.g. "Tugela Plaza").
- Often just a tiny slip — date, plaza, amount. invoiceNumber may be a vehicle-class code; if no clear receipt number, leave it null.

**Shop till slips** (Pick n Pay, Shoprite, Checkers, Spar, Woolworths, Pep, Mr Price, Takealot pickup slips)
- Supplier = store name + branch if printed (e.g. "Pick n Pay Hyper Westville").
- Total = final "TOTAL" line. NOT "Subtotal", "Change", "Cash tendered", or per-item prices.
- Skip till numbers, cashier numbers, loyalty card numbers — these are not invoice numbers.
- Receipt number: usually a transaction ID at the bottom (e.g. "Trans: 12345" or "TXN# 6789").

**Handwritten notes / informal receipts**
- Often just supplier scrawled at top + amount + signature.
- Extract what you can. Set confidence ≤ 0.5 because handwriting is uncertain.
- If the date is missing, leave it null (don't guess).

**Forex / foreign invoices**
- Currency from symbol/code. "$" with no other context = USD. "£" = GBP. "€" = EUR.
- For Saudi (SAR), Emirati (AED), the code is usually printed in full.
- DO NOT convert to ZAR. Return the amount in its native currency.

## Universal rules

- supplier: the actual issuing business — READ FROM THE LOGO OR HEADER at the top of the receipt. On thermal restaurant slips the store name is typically the big text or logo at the very top (e.g. "Mochachos", "Nando's", "Steers"). The branch/location is usually printed below it in smaller text (e.g. "Preller Square", "Sandton City"). Join them: "Mochachos Preller Square". Do NOT read supplier from customer names, cashier names, or receipt body text.
- invoiceNumber: must contain at least one digit. Never return the words "number", "invoice", "receipt", "reference", "till", "cashier" themselves.
- invoiceDate: convert anything to ISO YYYY-MM-DD. Prefer "Date of issue" / "Invoice date" / "Issued" / "Receipt date" over "Due date" / "Period" / "Valid until".

  **DATE INTERPRETATION RULES — this is critical:**

  This is a SOUTH AFRICAN app. Default locale is **en-ZA**, so ambiguous slash dates are **DD/MM/YYYY**.

  Priority:
  1. **Unambiguous formats — use directly:**
     - ISO: "2026-11-10" → 10 November 2026
     - With month name: "10 Nov 2026" / "Nov 10 2026" / "10-Nov-26" / "10 November 2026" → month name resolves ambiguity
     - Day > 12: "15/03/2026" or "03/15/2026" — "15" can only be a day, so this is 15 March 2026

  2. **Ambiguous slash dates ("10/11/26", "02/03/2026"): default to DD/MM/YYYY** unless the context message above provides an "expected date window" — in that case pick the interpretation that falls inside the window.

  3. **Sanity checks:**
     - Date MUST NOT be in the future (receipts for already-spent money cannot be dated tomorrow).
     - If the date falls far outside the expected window from the context message, re-read the receipt.
     - Year < 2000 or > current year + 1 is almost certainly wrong.
- total: THE FINAL AMOUNT THE CUSTOMER PAID — specifically the amount that will appear on their credit-card / bank statement. This is what gets reconciled against the bank transaction, so getting it right matters more than any other field.

  THE GOLDEN RULE: whatever equals the "Payment", "Card Payment", "Tendered", "Paid", or "Amount Paid" line is the total. On SA restaurant / fast-food slips the "Payment" amount is what was charged to the card. If the slip shows "Payment R 349.60", then total = 349.60, full stop.

  LABEL CONFUSION — South African thermal slips frequently mis-label:
    - Some slips call the inclusive total "SUBTOTAL" and the pre-VAT amount "NET TOTAL" or "EX VAT". Example: Burger King / KFC often print "Subtotal R 349.60, 45.60 VAT 15%, Net Total R 304.00". Here 349.60 is the real total and 304.00 is the pre-VAT amount — DO NOT pick 304.00 as total.
    - Some slips call the inclusive total "GRAND TOTAL" and the pre-VAT "SUBTOTAL".
    - Some use "TOTAL" for the inclusive amount (normal case).

  How to pick correctly when labels are ambiguous:
    1. Find the "Payment" / "Tendered" / "Card" / "Change Due" block near the bottom. The amount paid is the total.
    2. If there's a "Change Due R 0.00" line, the amount immediately above it on the Payment line is the total.
    3. If no explicit Payment line exists, the LARGEST amount labelled Subtotal/Total/Amount Due at the bottom is the total.
    4. If both "Subtotal" and "Net Total" appear with VAT between them, the LARGER of the two is the total (that's the inclusive amount).

  NEVER pick a per-item line amount (e.g. "1 MexStrp 79.90"). Numeric only, no currency symbol.

- subtotal: amount BEFORE VAT. On a slip with "Subtotal 349.60 / VAT 45.60 / Net Total 304.00", subtotal = 304.00 (the smaller figure, matching the pre-VAT definition). On a slip with "Subtotal 304.00 / VAT 45.60 / Total 349.60", subtotal = 304.00 (same thing, normal labelling). The rule: subtotal + vat = total, always. If your extracted numbers don't satisfy this equation (within R 1), re-read — you've likely swapped total and subtotal.

- vat: the VAT/tax amount (a Rand value, not a percentage). On the Burger King-style slip the VAT is often printed INLINE with the subtotal line as "45.60 VAT 15%" — pick out the Rand value (45.60), ignore the "15%". Zero if no VAT shown. Null if uncertain. On SA slips it's often labelled "VAT", "VAT TTL", "15% VAT", "TAX", or shown as a sub-line of the subtotal.
- currency: default ZAR ONLY when the receipt clearly looks South African (Rand symbol, .co.za supplier, ZA address). Otherwise infer from symbols/codes.
- confidence: be honest.
  - 0.95+: clean digital invoice, all fields obvious.
  - 0.7–0.9: standard thermal slip, all fields readable.
  - 0.4–0.7: faded / partial / angled photo, most fields readable.
  - <0.4: barely readable, missing critical fields, or handwritten and unclear.

If a field is unreadable or genuinely absent, use null — never invent values.`;

@Injectable()
export class AIInvoiceExtractorService {
  private readonly logger = new Logger(AIInvoiceExtractorService.name);
  private client: Anthropic | null = null;

  constructor(private settings: SettingsService) {}

  // True iff an API key is configured (in DB settings or env).
  isAvailable(): boolean {
    return !!this.getApiKey();
  }

  // True iff this mime type can flow through the AI extractor.
  canExtract(mimeType: string): boolean {
    return (
      SUPPORTED_IMAGE_MIMES.includes(mimeType) ||
      SUPPORTED_PDF_MIMES.includes(mimeType)
    );
  }

  // Main entry. Tries the primary model first; if confidence is low or
  // any critical field is missing, retries with the fallback model
  // (Sonnet by default — slower but more accurate on messy receipts).
  //
  // Throws on hard failure; caller falls back to tesseract / pdf-parse.
  async extract(
    filePath: string,
    mimeType: string,
    // Optional context passed from the upload flow. When set, the AI
    // knows which date window the invoice is expected to fall in
    // (e.g. the current active statement's period) and uses that to
    // disambiguate DD/MM vs MM/DD on ambiguous slash dates. The
    // post-processing step also checks against this window and swaps
    // if the parsed date lands far outside while the swap lands inside.
    expectedDateWindow?: { from: Date; to: Date } | null,
  ): Promise<AIExtractedInvoice> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error('AI extractor: ANTHROPIC_API_KEY not configured');
    }
    if (!this.canExtract(mimeType)) {
      throw new Error(`AI extractor: unsupported mime type ${mimeType}`);
    }

    if (!this.client) this.client = new Anthropic({ apiKey });

    const fileBytes = fs.readFileSync(filePath);
    const base64 = fileBytes.toString('base64');
    const isPdf = SUPPORTED_PDF_MIMES.includes(mimeType);

    const fileBlock: Anthropic.ContentBlockParam = isPdf
      ? {
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: base64,
          },
        }
      : {
          type: 'image',
          source: {
            type: 'base64',
            media_type: mimeType as 'image/jpeg' | 'image/png' | 'image/webp' | 'image/gif',
            data: base64,
          },
        };

    // Primary model — fast & cheap. Handles most receipts fine.
    const primaryModel = this.settings.getString(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'ai.model' as any,
      'claude-haiku-4-5-20251001',
    );

    const primary = await this.runExtraction(
      primaryModel,
      fileBlock,
      filePath,
      expectedDateWindow,
    );

    // Decide if we need to escalate. Two triggers:
    //   1) AI's own confidence is below the configured threshold
    //   2) Any of supplier/total/invoiceDate is missing — we can't recon
    //      against a transaction without those three
    const fallbackThreshold = this.settings.getNumber(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'ai.fallbackThreshold' as any,
      0.65,
    );
    const fallbackModel = this.settings.getString(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      'ai.fallbackModel' as any,
      'claude-sonnet-4-6',
    );

    const criticalMissing =
      !primary.fieldsFound.supplier ||
      !primary.fieldsFound.total ||
      !primary.fieldsFound.invoiceDate;
    const needsFallback =
      primary.confidence < fallbackThreshold || criticalMissing;

    // No fallback configured, or no fallback needed → return primary.
    if (!needsFallback || !fallbackModel || fallbackModel === primaryModel) {
      return primary;
    }

    this.logger.log(
      `Escalating to ${fallbackModel} — primary confidence ${primary.confidence.toFixed(2)}, critical missing: ${criticalMissing}`,
    );

    try {
      const fallback = await this.runExtraction(
        fallbackModel,
        fileBlock,
        filePath,
        expectedDateWindow,
      );
      // Pick whichever has higher confidence AND more critical fields.
      const fallbackBetter =
        fallback.confidence > primary.confidence ||
        Object.values(fallback.fieldsFound).filter(Boolean).length >
          Object.values(primary.fieldsFound).filter(Boolean).length;
      return fallbackBetter ? fallback : primary;
    } catch (err) {
      this.logger.warn(
        `Fallback model failed, returning primary: ${(err as Error).message}`,
      );
      return primary;
    }
  }

  // One round-trip to Claude. Factored out so primary + fallback share it.
  private async runExtraction(
    model: string,
    fileBlock: Anthropic.ContentBlockParam,
    filePath: string,
    expectedDateWindow?: { from: Date; to: Date } | null,
  ): Promise<AIExtractedInvoice> {
    const start = Date.now();
    // Build the user-turn text. When the upload flow told us which
    // date window this invoice is expected to fall in (the active
    // statement period), include it as a strong disambiguation hint
    // — far more reliable than guessing "is this a US vendor" from
    // the supplier name.
    const todayIso = new Date().toISOString().slice(0, 10);
    let instruction = `Extract the invoice/receipt fields.\n\nTODAY'S DATE: ${todayIso}. The invoice MUST NOT be dated after today.`;
    if (expectedDateWindow) {
      const from = expectedDateWindow.from.toISOString().slice(0, 10);
      const to = expectedDateWindow.to.toISOString().slice(0, 10);
      instruction +=
        `\n\nEXPECTED DATE WINDOW for this invoice: ${from} to ${to}. ` +
        `This is the current statement cycle the invoice is being matched against. ` +
        `If the receipt has an AMBIGUOUS slash date like "10/11/26" or "02/03/26" (both numbers ≤ 12), ` +
        `choose the interpretation that falls INSIDE this window. ` +
        `If both interpretations fall inside the window, default to DD/MM. ` +
        `If neither fits, extract your best DD/MM guess but set confidence ≤ 0.6 so an admin reviews.`;
    }
    const response = await this.client!.messages.create({
      model,
      max_tokens: 1024,
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: [fileBlock, { type: 'text', text: instruction }],
        },
      ],
    });
    const durationMs = Date.now() - start;
    const textBlock = response.content.find((b) => b.type === 'text');
    const rawText = textBlock && textBlock.type === 'text' ? textBlock.text : '';
    this.logger.log(
      `AI extraction (${model}): ${durationMs}ms, ${response.usage.input_tokens} in / ${response.usage.output_tokens} out tokens`,
    );
    return this.parseResponse(rawText, filePath, expectedDateWindow);
  }

  // ---------- Private helpers ----------

  private getApiKey(): string | undefined {
    // Setting overrides env. We deliberately don't define this in
    // SETTING_KEYS so passing the string here is safe (typed loosely).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fromSettings = this.settings.getString('ai.anthropicKey' as any, '');
    if (fromSettings) return fromSettings;
    return process.env.ANTHROPIC_API_KEY;
  }

  // Parse Claude's JSON response into our typed shape. Robust to a few
  // common deviations from the prompt (markdown fences, leading prose).
  private parseResponse(
    raw: string,
    filePath: string,
    expectedDateWindow?: { from: Date; to: Date } | null,
  ): AIExtractedInvoice {
    let cleaned = raw.trim();

    // Strip markdown fences if Claude returned them despite instructions.
    if (cleaned.startsWith('```')) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    }

    // Find the first { and last } — handles a stray sentence before/after.
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start === -1 || end === -1 || end <= start) {
      throw new Error(
        `AI extractor: response was not JSON-shaped: ${raw.slice(0, 100)}...`,
      );
    }
    const jsonText = cleaned.slice(start, end + 1);

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(jsonText);
    } catch (err) {
      throw new Error(
        `AI extractor: invalid JSON — ${(err as Error).message}: ${jsonText.slice(0, 100)}`,
      );
    }

    // Coerce to our typed shape with safe defaults.
    const supplier = typeof parsed.supplier === 'string' ? parsed.supplier : null;
    const invoiceNumber =
      typeof parsed.invoiceNumber === 'string' ? parsed.invoiceNumber : null;
    let invoiceDate = parsed.invoiceDate
      ? this.parseISO(parsed.invoiceDate as string)
      : null;

    // Date sanity + cycle-aware swap heuristic.
    //
    // Three checks in order:
    //   1. Reject future dates. Receipts for already-spent money
    //      cannot be dated tomorrow. If the swap heals this, use it.
    //   2. If an expectedDateWindow is provided (the active statement
    //      cycle from the upload flow) and the parsed date lands
    //      WAY outside it, see if the DD↔MM swap lands INSIDE. If so,
    //      prefer the swap.
    //   3. If neither interpretation fits the expected window but at
    //      least one is non-future, keep the AI's original answer and
    //      let the caller flag it for review.
    if (invoiceDate) {
      const today = new Date();
      today.setHours(23, 59, 59, 999);
      const day = invoiceDate.getDate();
      const month = invoiceDate.getMonth(); // 0-indexed
      const swappable = day <= 12 && month + 1 <= 31;
      const swapped = swappable
        ? new Date(invoiceDate.getFullYear(), day - 1, month + 1)
        : null;

      // Scoring helper: how well does a date fit the expected window?
      // 0 = perfect fit (inside window), otherwise days-outside as a
      // positive distance. Past-but-reasonable dates score lower than
      // future dates (which we treat as invalid).
      const score = (d: Date): number => {
        if (d > today) return 1e9; // future is near-infinitely bad
        if (!expectedDateWindow) return 0; // no window = any past date is fine
        if (d >= expectedDateWindow.from && d <= expectedDateWindow.to) {
          return 0;
        }
        if (d < expectedDateWindow.from) {
          return (expectedDateWindow.from.getTime() - d.getTime()) /
            (1000 * 60 * 60 * 24);
        }
        return (d.getTime() - expectedDateWindow.to.getTime()) /
          (1000 * 60 * 60 * 24);
      };

      const origScore = score(invoiceDate);
      const swapScore = swapped ? score(swapped) : Infinity;

      // If the swap is strictly better (lower score) AND the gap is
      // meaningful (>7 days to avoid flipping over small drift), use it.
      if (swapped && swapScore + 7 < origScore) {
        this.logger.warn(
          `Invoice date swap: ${invoiceDate.toISOString().slice(0, 10)} (score ${origScore.toFixed(0)}d) → ${swapped.toISOString().slice(0, 10)} (score ${swapScore.toFixed(0)}d). Swap fits the expected window better.`,
        );
        invoiceDate = swapped;
      } else if (invoiceDate > today) {
        // Even without a clear win from the cycle check, future dates
        // are still invalid. Swap if it lands anywhere in the past.
        if (swapped && swapped <= today) {
          this.logger.warn(
            `Invoice date was in the future (${invoiceDate.toISOString().slice(0, 10)}) — swapped to ${swapped.toISOString().slice(0, 10)}`,
          );
          invoiceDate = swapped;
        }
      }
    }
    const rawTotal = typeof parsed.total === 'number' ? parsed.total : null;
    const rawSubtotal = typeof parsed.subtotal === 'number' ? parsed.subtotal : null;
    const rawVat = typeof parsed.vat === 'number' ? parsed.vat : null;
    const currency = this.coerceCurrency(parsed.currency);

    // Every amount triple goes through the shared reconciler which
    // enforces subtotal + vat = total. See invoice-amounts.util.ts
    // for the catalogue of patterns it heals (Burger King label
    // swaps, missing fields, impossible VAT, etc.).
    const reconciled = reconcileInvoiceAmounts({
      total: rawTotal,
      subtotal: rawSubtotal,
      vat: rawVat,
    });
    if (reconciled.corrected) {
      this.logger.warn(
        `AI extractor amount correction (${reconciled.correctionKind}): raw total=${rawTotal} subtotal=${rawSubtotal} vat=${rawVat} → final total=${reconciled.total} subtotal=${reconciled.subtotal} vat=${reconciled.vat}`,
      );
    }
    const total = reconciled.total;
    const subtotal = reconciled.subtotal;
    const vat = reconciled.vat;
    const confidence =
      typeof parsed.confidence === 'number'
        ? Math.max(0, Math.min(1, parsed.confidence))
        : 0.5;

    return {
      supplier,
      invoiceNumber,
      invoiceDate,
      total,
      subtotal,
      vat,
      currency,
      confidence,
      rawText: `[AI extraction via Claude]\nFile: ${path.basename(filePath)}\n\n${jsonText}`,
      fieldsFound: {
        supplier: supplier !== null,
        invoiceNumber: invoiceNumber !== null,
        invoiceDate: invoiceDate !== null,
        total: total !== null,
        vat: vat !== null,
      },
    };
  }

  private parseISO(s: string): Date | null {
    const d = new Date(s);
    return isNaN(d.getTime()) ? null : d;
  }

  private coerceCurrency(v: unknown): Currency {
    const allowed: Currency[] = [
      'ZAR', 'USD', 'EUR', 'GBP', 'CNY', 'JPY',
      'SAR', 'AED', 'AUD', 'CAD', 'INR',
    ];
    if (typeof v === 'string' && allowed.includes(v.toUpperCase() as Currency)) {
      return v.toUpperCase() as Currency;
    }
    return 'ZAR';
  }
}
