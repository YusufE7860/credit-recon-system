import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  PdfParserService,
  ParsedCardSection,
  ParsedStatement,
  looksLikeBankFee,
} from './pdf-parser.service';
import {
  AIStatementExtractorService,
  AIStatementResult,
  AIStatementRow,
} from './ai-statement-extractor.service';
import { ReconciliationService } from '../reconciliation/reconciliation.service';
import { MailerService } from '../mailer/mailer.service';
import { SettingsService, SETTING_KEYS } from '../settings/settings.service';
import { JwtUser, isPrivileged } from '../auth/role.enum';
import {
  normaliseLast4,
  normaliseMaskedNumber,
  normaliseCardholderName,
} from '../cards/cards.service';
import * as fs from 'fs';
import * as path from 'path';
// csv-parser exports a function as its default. With esModuleInterop on
// (which NestJS sets by default), default import is the right form here.
import csv from 'csv-parser';

// Cap upload size — multi-page PDF statements can run 20–40 MB.
// Must stay ≤ Nginx's client_max_body_size in deploy/nginx-recon.conf.
export const MAX_STATEMENT_FILE_SIZE = 50 * 1024 * 1024; // 50 MB
export const ALLOWED_STATEMENT_MIME_TYPES = [
  'text/csv',
  'application/vnd.ms-excel',
  'application/csv',
  'text/plain', // some browsers send this for .csv
  'application/pdf',
];

// Synonyms we accept for each column. Bank CSVs use different names
// for the same fields — this normalizes them.
const HEADER_SYNONYMS = {
  date: [
    'date',
    'transaction date',
    'posting date',
    'trans date',
    'txn date',
    'value date',
  ],
  merchant: [
    'merchant',
    'description',
    'narrative',
    'reference',
    'memo',
    'details',
  ],
  amount: [
    'amount',
    'value',
    'debit',
    'transaction amount',
    'amount (zar)',
    'amount (usd)',
  ],
  // Optional columns — if present we use them.
  category: ['category', 'type'],
  cardLast4: ['card', 'card number', 'last 4', 'card last 4'],
};

export interface UploadStatementMeta {
  statementName?: string;
  bankName?: string;
  cardLast4?: string;
  periodStart?: string;
  periodEnd?: string;
}

// Turn "FNB-Visa Statement Apr 2026.pdf" into "FNB-Visa Statement Apr 2026".
// Falls back to a generic "Statement" if the result is empty / weird so the
// row always has a non-blank name.
function nameFromFilename(originalName: string): string {
  const noExt = originalName.replace(/\.[A-Za-z0-9]{1,6}$/, '');
  const cleaned = noExt.replace(/[._]+/g, ' ').trim();
  return cleaned.length > 0 ? cleaned : 'Statement';
}

// One row as it comes out of the CSV (raw strings).
type CsvRow = Record<string, string>;

// Normalized row — what we actually need to insert.
interface NormalizedTxn {
  amount: number;
  merchant: string;
  category: string | null;
  cardLast4: string | null;
  transactionDate: Date;
}

@Injectable()
export class StatementsService {
  private readonly logger = new Logger(StatementsService.name);

  // In-memory progress tracker — keyed by placeholder statement id,
  // value is the live percent + human message. Lives only in process
  // memory because:
  //   1) a crash drops progress harmlessly (user just doesn't see bar
  //      updates — the statement row still reflects final state)
  //   2) 36-section updates would thrash the DB
  //   3) progress is read-mostly-by-the-same-polling-client; no
  //      cross-instance sync needed on single-node PM2.
  // Cleaned up when the statement finishes (success or failure).
  private readonly progressTracker = new Map<
    string,
    { percent: number; message: string; updatedAt: number }
  >();

  private setProgress(statementId: string, percent: number, message: string) {
    this.progressTracker.set(statementId, {
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      message,
      updatedAt: Date.now(),
    });
  }

  private clearProgress(statementId: string) {
    this.progressTracker.delete(statementId);
  }

  getLiveProgress(
    statementId: string,
  ): { percent: number; message: string } | null {
    const v = this.progressTracker.get(statementId);
    if (!v) return null;
    return { percent: v.percent, message: v.message };
  }

  constructor(
    private prisma: PrismaService,
    private pdfParser: PdfParserService,
    // Used to auto-run reconciliation after a statement is imported
    // (or re-imported following a delete). Without this hook, invoices
    // uploaded mid-month sat in PENDING forever once a statement landed,
    // because nothing was calling the matcher.
    private reconciliation: ReconciliationService,
    private mailer: MailerService,
    private aiStatement: AIStatementExtractorService,
    private settings: SettingsService,
  ) {}

  // Try AI extraction first; if it fails or the API key isn't
  // configured, fall back to the regex parser. Returns a ParsedStatement
  // (the shape the rest of the importer already expects) plus a list of
  // ADVANCE rows the AI classified — those need CardAdvance records
  // rather than Transactions.
  private async parseStatementSmart(
    filePath: string,
    // Optional progress callback. Called with a 0..1 fraction + a
    // human-readable sub-step. The caller (processPdfInBackground)
    // wraps that into whole-pipeline percent updates.
    onProgress?: (fraction: number, message: string) => void,
  ): Promise<{
    parsed: ParsedStatement;
    advances: Array<{
      cardLast4: string;
      date: Date;
      amount: number;      // positive amount
      sourceRef: string;
    }>;
    source: 'ai' | 'regex';
  }> {
    if (this.aiStatement.isAvailable()) {
      try {
        const ai = await this.aiStatement.extract(
          filePath,
          (done, total) => {
            onProgress?.(
              done / Math.max(1, total),
              `Reading card section ${done} of ${total}…`,
            );
          },
        );
        this.logger.log(
          `AI statement extraction: ${ai.cards.length} card sections, confidence ${(ai.confidence * 100).toFixed(0)}%`,
        );

        // Diagnostic: break the AI output down by row kind BEFORE we
        // decide whether to trust it. This is how we tell whether the
        // AI is inflating totals by mis-classifying credits (Balance
        // Transferred, Payment) as PURCHASE, or including sections it
        // was told to skip. Logged unconditionally so we have the
        // numbers even when the sanity check accepts the extraction.
        const byKind: Record<string, { count: number; sum: number }> = {};
        const suspiciousRows: Array<{
          card: string;
          date: string;
          merchant: string;
          amount: number;
          kind: string;
        }> = [];
        for (const c of ai.cards) {
          for (const r of c.rows) {
            const bucket = byKind[r.kind] ?? { count: 0, sum: 0 };
            bucket.count += 1;
            bucket.sum += r.amount;
            byKind[r.kind] = bucket;
            // Flag anything that mentions balance transfer / payment
            // in the merchant field but wasn't classified as PAYMENT
            // — that's our top suspect for the R 141k over-count.
            const m = r.merchant.toLowerCase();
            if (
              (m.includes('balance transfer') ||
                m.includes('payment received') ||
                m.includes('payment - thank') ||
                m.includes('thank you')) &&
              r.kind !== 'PAYMENT' &&
              r.kind !== 'ADVANCE'
            ) {
              suspiciousRows.push({
                card: c.last4,
                date: r.date,
                merchant: r.merchant,
                amount: r.amount,
                kind: r.kind,
              });
            }
          }
        }
        const kindReport = Object.entries(byKind)
          .map(
            ([k, v]) =>
              `${k}=${v.count}×R${v.sum.toFixed(2)}`,
          )
          .join(', ');
        this.logger.log(`AI row breakdown by kind: ${kindReport}`);

        // Dump the top 20 largest PURCHASE rows from the AI — this
        // reveals what's getting classified as spend when it shouldn't
        // be. If we see "Payment Received" or "Balance Transferred"
        // in this list, the prompt/filter isn't catching those exact
        // strings. If we see very-large legitimate merchant names,
        // the AI is right and the regex is wrong.
        const allPurchases: Array<{
          card: string;
          date: string;
          merchant: string;
          amount: number;
        }> = [];
        for (const c of ai.cards) {
          for (const r of c.rows) {
            if (r.kind === 'PURCHASE') {
              allPurchases.push({
                card: c.last4,
                date: r.date,
                merchant: r.merchant,
                amount: r.amount,
              });
            }
          }
        }
        allPurchases.sort((a, b) => b.amount - a.amount);
        this.logger.log('AI top 20 PURCHASE rows (largest first):');
        for (const p of allPurchases.slice(0, 20)) {
          this.logger.log(
            `  R${p.amount.toFixed(2).padStart(12)} · card ${p.card} · ${p.date} · "${p.merchant}"`,
          );
        }
        if (suspiciousRows.length > 0) {
          this.logger.warn(
            `AI mis-classified rows (${suspiciousRows.length} rows that look like payments/transfers but weren't PAYMENT/ADVANCE):`,
          );
          for (const s of suspiciousRows.slice(0, 20)) {
            this.logger.warn(
              `  • card ${s.card}, ${s.date}, "${s.merchant}" R${s.amount.toFixed(2)} → ${s.kind}`,
            );
          }
          if (suspiciousRows.length > 20) {
            this.logger.warn(`  … +${suspiciousRows.length - 20} more`);
          }
        }

        // Sanity check — the bank's "Transactions" total is the net of
        // every SIGNED row on the statement: purchases, refunds AND
        // advances (FNB transfers Cr etc.). Advances reduce the balance
        // owed even though we store them separately, so they belong in
        // the comparison sum. PAYMENT rows are the ONE exception —
        // they're customer payments against last cycle's Amount Owing,
        // reported separately on page 1 as "Payment Received", and
        // not part of the "Transactions" total.
        if (ai.bankStatedTotal != null) {
          const sum = ai.cards.reduce(
            (acc, c) =>
              acc +
              c.rows
                .filter((r) => r.kind !== 'PAYMENT')
                .reduce((s, r) => s + r.amount, 0),
            0,
          );
          const drift = Math.abs(sum - ai.bankStatedTotal);
          const driftPct = (drift / ai.bankStatedTotal) * 100;
          this.logger.log(
            `AI statement sanity check: rows sum R ${sum.toFixed(2)} vs bank stated R ${ai.bankStatedTotal.toFixed(2)} (drift ${driftPct.toFixed(1)}%)`,
          );
          if (driftPct > 10) {
            throw new Error(
              `AI extraction rejected — row sum R ${sum.toFixed(2)} is off by ${driftPct.toFixed(0)}% from bank total R ${ai.bankStatedTotal.toFixed(2)}. ` +
                `AI probably included the Expense Summary table or bookkeeping rows.`,
            );
          }
        }

        return {
          parsed: this.aiToParsedStatement(ai),
          advances: this.extractAdvancesFromAI(ai),
          source: 'ai',
        };
      } catch (err) {
        this.logger.warn(
          `AI statement extraction failed — falling back to regex: ${(err as Error).message}`,
        );
      }
    }
    // Regex fallback (existing pipeline).
    const parsed = await this.pdfParser.parseStatement(filePath);
    return { parsed, advances: [], source: 'regex' };
  }

  // Look up a Card by last4. Used when persisting AI-classified
  // advances against a specific card. Returns null when no card
  // matches (advances for unknown cards are logged + skipped).
  private async findCardByLast4(last4: string) {
    const clean = last4.trim();
    if (!clean) return null;
    return this.prisma.card.findFirst({
      where: { last4: clean },
      // If multiple cards share last4 (rare but possible after a
      // re-issue), prefer one that has an assigned user.
      orderBy: [{ assignedUserId: 'desc' }, { createdAt: 'asc' }],
    });
  }

  // Convert the AI's per-row output into the ParsedStatement shape that
  // importCardSection() expects. We DROP rows that shouldn't become
  // transactions (ADVANCE — those become CardAdvance rows instead;
  // PAYMENT — a bookkeeping entry between statements, not a real
  // spend). Everything else (PURCHASE, REFUND, FEE, INTEREST, OTHER)
  // becomes a Transaction, with sign preserved.
  private aiToParsedStatement(ai: AIStatementResult): ParsedStatement {
    return {
      statementDate: ai.statementDate ? new Date(ai.statementDate) : null,
      parentAccount: ai.parentAccount,
      bankStatedTotal: ai.bankStatedTotal,
      rawTextLength: ai.rawJson.length,
      warnings: ai.warnings,
      cards: ai.cards.map((c) => ({
        last4: c.last4,
        maskedNumber: c.maskedNumber,
        cardholderName: c.cardholderName,
        creditLimit: c.creditLimit,
        transactions: c.rows
          .filter((r) => r.kind !== 'ADVANCE' && r.kind !== 'PAYMENT')
          .map((r) => ({
            date: new Date(r.date),
            merchant: r.merchant,
            location: r.location,
            amount: r.amount,
            isFee: r.kind === 'FEE' || r.kind === 'INTEREST',
          })),
      })),
    };
  }

  // Pull out the ADVANCE-classified rows across every card section.
  // Amount is normalized to a positive number for CardAdvance (the
  // AI sign convention has ADVANCE as negative, since it reduces the
  // amount owed — but a CardAdvance record is naturally positive).
  private extractAdvancesFromAI(ai: AIStatementResult): Array<{
    cardLast4: string;
    date: Date;
    amount: number;
    sourceRef: string;
  }> {
    const out: Array<{
      cardLast4: string;
      date: Date;
      amount: number;
      sourceRef: string;
    }> = [];
    for (const c of ai.cards) {
      for (const r of c.rows) {
        if (r.kind !== 'ADVANCE') continue;
        out.push({
          cardLast4: c.last4,
          date: new Date(r.date),
          amount: Math.abs(r.amount),
          sourceRef: r.location ? `${r.merchant} · ${r.location}` : r.merchant,
        });
      }
    }
    return out;
  }

  // After a statement is imported (and auto-recon has run), email each
  // cardholder whose card appears on it with their still-unmatched
  // transactions in the statement's period. Fire-and-forget: any
  // failure logs but never breaks the import.
  private async emailCardholdersAboutStatement(statement: {
    id: string;
    statementName: string;
    periodStart: Date | null;
    periodEnd: Date | null;
  }): Promise<void> {
    // Global kill-switch — flip off in Admin → Settings while
    // testing so uploads don't spam real cardholders. Default true.
    const enabled = this.settings.getBoolean(
      SETTING_KEYS.NOTIFY_STATEMENT_EMAILS,
      true,
    );
    if (!enabled) {
      this.logger.log(
        `Statement ${statement.id}: cardholder emails disabled by setting — skipping.`,
      );
      return;
    }
    try {
      // Pull every transaction on this statement, joined with its card
      // and card owner. Group by owner userId in JS, then per group
      // build the list of still-unmatched purchase rows in the period.
      const txns = await this.prisma.transaction.findMany({
        where: { statementId: statement.id },
        select: {
          id: true,
          merchant: true,
          amount: true,
          transactionDate: true,
          cardLast4: true,
          matched: true,
          noMatchRequired: true,
          userId: true,
        },
      });
      // Group by userId (the card's assigned user at import time).
      const byUser = new Map<
        string,
        Array<{
          merchant: string;
          amount: number;
          date: Date;
          cardLast4: string | null;
          matched: boolean;
          noMatchRequired: boolean;
        }>
      >();
      for (const t of txns) {
        if (!t.userId) continue;
        const list = byUser.get(t.userId) ?? [];
        list.push({
          merchant: t.merchant || '(unknown merchant)',
          amount: t.amount,
          date: t.transactionDate,
          cardLast4: t.cardLast4,
          matched: t.matched,
          noMatchRequired: t.noMatchRequired,
        });
        byUser.set(t.userId, list);
      }
      if (byUser.size === 0) {
        this.logger.log(
          `Statement ${statement.id}: no owned transactions — no cardholder emails to send.`,
        );
        return;
      }
      // Look up all cardholders in one query.
      const users = await this.prisma.user.findMany({
        where: { id: { in: Array.from(byUser.keys()) }, active: true },
        select: { id: true, name: true, email: true },
      });
      for (const u of users) {
        const rows = byUser.get(u.id) ?? [];
        // Purchase-side unmatched only. Refund lines (negative amounts)
        // and bank-fee rows never need chasing.
        const unmatched = rows
          .filter(
            (r) => !r.matched && !r.noMatchRequired && r.amount > 0,
          )
          .sort((a, b) => a.date.getTime() - b.date.getTime());
        try {
          await this.mailer.sendStatementUploadedToCardholder({
            to: u.email,
            name: u.name,
            statementName: statement.statementName,
            periodStart: statement.periodStart,
            periodEnd: statement.periodEnd,
            unmatched,
          });
        } catch (err) {
          this.logger.warn(
            `Statement ${statement.id}: email to ${u.email} failed: ${(err as Error).message}`,
          );
        }
      }
      this.logger.log(
        `Statement ${statement.id}: emailed ${users.length} cardholder(s) about the new upload.`,
      );
    } catch (err) {
      this.logger.warn(
        `Statement ${statement.id}: cardholder email dispatch failed: ${(err as Error).message}`,
      );
    }
  }

  async list(currentUser: JwtUser) {
    // Visibility rules:
    //   - ADMIN/REPORTING: every statement.
    //   - USER: statements that they uploaded OR that contain any of
    //     their transactions (so the dashboard's Statement dropdown
    //     shows periods where they actually had spend, not only ones
    //     they themselves happened to upload — which is nearly never).
    //   - UPLOADER: only what they uploaded (rarely any). Kept for
    //     backward compat; UPLOADERs don't see the dashboard anyway.
    const where = isPrivileged(currentUser.role)
      ? undefined
      : currentUser.role === 'USER'
      ? {
          OR: [
            { userId: currentUser.sub },
            { transactions: { some: { userId: currentUser.sub } } },
          ],
        }
      : { userId: currentUser.sub };
    return this.prisma.statement.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      include: {
        _count: { select: { transactions: true } },
      },
    });
  }

  // Lightweight polling endpoint payload. Returns only the fields the
  // upload page needs to know: current status, error (if any),
  // imported/skipped counts once the parse is done. Deliberately does
  // NOT include the transaction list — that would balloon the response
  // during polling and add DB load. The dedicated getById endpoint
  // still returns the full statement when the user clicks in.
  //
  // Because the async path may delete the placeholder row and create a
  // new one when the parse succeeds, this endpoint also searches by
  // the placeholder's fileHash — if the id lookup fails, we look up
  // the newest COMPLETED / FAILED row with the same hash so the
  // frontend's polling loop still finds the outcome.
  async getStatus(id: string, currentUser?: JwtUser) {
    let statement = await this.prisma.statement.findUnique({
      where: { id },
      select: {
        id: true,
        statementName: true,
        status: true,
        errorMessage: true,
        importedCount: true,
        skippedCount: true,
        fileHash: true,
        periodStart: true,
        periodEnd: true,
      },
    });

    // Placeholder was replaced — look for the resolved row by hash.
    if (!statement) {
      // Without a hash we can't do the recovery lookup; report gone.
      return { id, status: 'NOT_FOUND' as const };
    }
    if (statement.status === 'PROCESSING' && statement.fileHash) {
      const resolved = await this.prisma.statement.findFirst({
        where: { fileHash: statement.fileHash, status: { not: 'PROCESSING' } },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          statementName: true,
          status: true,
          errorMessage: true,
          importedCount: true,
          skippedCount: true,
          fileHash: true,
          periodStart: true,
          periodEnd: true,
        },
      });
      if (resolved) statement = resolved;
    }

    // Non-privileged callers can only poll their own uploads.
    if (
      currentUser &&
      !isPrivileged(currentUser.role) &&
      statement.status !== 'NOT_FOUND'
    ) {
      // Extra ownership check for regular users.
      const owned = await this.prisma.statement.findFirst({
        where: { id: statement.id, userId: currentUser.sub },
        select: { id: true },
      });
      if (!owned) return { id: statement.id, status: 'FORBIDDEN' as const };
    }

    // Fold live progress (if we have any) onto the response so the
    // frontend's progress bar reflects the current sub-step. Only
    // meaningful while status === PROCESSING; terminal states can
    // ignore the fields.
    const live = this.getLiveProgress(statement.id);
    return {
      ...statement,
      progressPercent: live?.percent ?? (statement.status === 'COMPLETED' ? 100 : 0),
      progressMessage: live?.message ?? null,
    };
  }

  async getById(id: string, currentUser?: JwtUser) {
    const statement = await this.prisma.statement.findUnique({
      where: { id },
      include: {
        transactions: { orderBy: { transactionDate: 'desc' } },
      },
    });

    if (!statement) {
      throw new NotFoundException(`Statement ${id} not found`);
    }

    if (
      currentUser &&
      !isPrivileged(currentUser.role) &&
      statement.userId !== currentUser.sub
    ) {
      throw new NotFoundException(`Statement ${id} not found`);
    }
    return statement;
  }

  // Delete a statement AND all its transactions in one atomic operation.
  //   - Any invoices matched to those transactions get unlinked first
  //     (transactionId=null, status=UNMATCHED) so the FK delete can
  //     proceed without violating the @unique constraint on Invoice.
  //   - Transactions get hard-deleted (the schema's onDelete: SetNull
  //     would orphan them, which isn't what the user wants).
  //   - The Statement row itself is deleted last.
  //   - The source file on disk is removed last of all.
  async delete(id: string) {
    const statement = await this.getById(id);

    // Collect the txn IDs upfront — used for both the invoice-unmatch
    // step and the actual delete.
    const txnIds = (
      await this.prisma.transaction.findMany({
        where: { statementId: id },
        select: { id: true },
      })
    ).map((t) => t.id);

    await this.prisma.$transaction(async (tx) => {
      if (txnIds.length > 0) {
        // 1. Reset any invoices that pointed at these transactions.
        //    Otherwise the transaction.delete below fails with an FK
        //    constraint violation (Invoice.transactionId is @unique).
        await tx.invoice.updateMany({
          where: { transactionId: { in: txnIds } },
          data: {
            transactionId: null,
            matchedAt: null,
            status: 'UNMATCHED',
          },
        });

        // 2. Hard-delete the transactions themselves.
        await tx.transaction.deleteMany({
          where: { id: { in: txnIds } },
        });
      }

      // 3. Delete the parent Statement row.
      await tx.statement.delete({ where: { id } });
    });

    // 4. Remove the source file from disk last so a DB failure above
    //    doesn't leave us with a deleted file but a half-deleted record.
    if (statement.filePath) {
      const abs = path.join(process.cwd(), 'uploads', statement.filePath);
      if (fs.existsSync(abs)) {
        try {
          fs.unlinkSync(abs);
        } catch (err) {
          this.logger.warn(
            `Statement file unlink failed: ${(err as Error).message}`,
          );
        }
      }
    }

    return {
      success: true,
      deletedTransactionCount: txnIds.length,
    };
  }

  // Return the absolute path + MIME type for a statement's source file
  // so the controller can stream it back. Used by the "View PDF" button
  // on the Reports → Statements tab.
  async getFilePath(
    id: string,
    currentUser: JwtUser,
  ): Promise<{ absolutePath: string; mimeType: string; originalName: string }> {
    const statement = await this.getById(id, currentUser);
    if (!statement.filePath) {
      throw new NotFoundException('Statement has no source file on disk.');
    }
    const absolutePath = path.join(
      process.cwd(),
      'uploads',
      statement.filePath,
    );
    if (!fs.existsSync(absolutePath)) {
      throw new NotFoundException(
        'Statement file is missing on disk — was it removed manually?',
      );
    }
    // Cheap MIME sniff by extension; we only accept CSV + PDF on upload.
    const ext = path.extname(statement.filePath).toLowerCase();
    const mimeType =
      ext === '.pdf'
        ? 'application/pdf'
        : ext === '.csv'
        ? 'text/csv'
        : 'application/octet-stream';
    return {
      absolutePath,
      mimeType,
      originalName: statement.statementName + ext,
    };
  }

  // Upload + parse + import in one operation. Dispatches to CSV or PDF
  // handler based on the file's MIME type.
  async createFromUpload(
    file: Express.Multer.File,
    meta: UploadStatementMeta,
    userId: string,
  ) {
    if (!ALLOWED_STATEMENT_MIME_TYPES.includes(file.mimetype)) {
      fs.unlinkSync(file.path);
      throw new BadRequestException(
        `Unsupported file type: ${file.mimetype}`,
      );
    }

    // PDFs (multi-card bank statements) take the async path — AI
    // extraction can take a minute or two, so we return immediately
    // with a placeholder statement id and process in the background.
    // The frontend polls /statements/:id/status until it flips to
    // COMPLETED (or FAILED). This prevents the "browser thinks it
    // failed, user re-uploads, now we have duplicates" problem.
    if (file.mimetype === 'application/pdf') {
      return this.createFromPdfUploadAsync(file, meta, userId);
    }

    // ---- CSV path (single-card statement) ----
    // Read + parse the CSV first so we know how many rows we got.
    const rows = await this.parseCsv(file.path);
    if (rows.length === 0) {
      fs.unlinkSync(file.path);
      throw new BadRequestException(
        'CSV is empty or had no parseable header row',
      );
    }

    const headerMap = this.buildHeaderMap(Object.keys(rows[0]));
    if (!headerMap.date || !headerMap.merchant || !headerMap.amount) {
      fs.unlinkSync(file.path);
      throw new BadRequestException(
        `CSV is missing required columns. Need date, merchant/description, and amount. Saw: ${Object.keys(rows[0]).join(', ')}`,
      );
    }

    // Normalize every row; collect successes and skip-count separately.
    const normalized: NormalizedTxn[] = [];
    let skipped = 0;
    for (const row of rows) {
      const n = this.normalizeRow(row, headerMap);
      if (n) {
        normalized.push(n);
      } else {
        skipped++;
      }
    }

    this.logger.log(
      `Parsed ${rows.length} CSV rows — ${normalized.length} imported, ${skipped} skipped`,
    );

    // Auto-derive period when the caller didn't supply one. We pick
    // min/max transaction dates so the period always reflects what's
    // actually in the file — handy for the admin recon generator.
    let autoPeriodStart: Date | null = null;
    let autoPeriodEnd: Date | null = null;
    if (normalized.length > 0) {
      const sorted = [...normalized].sort(
        (a, b) =>
          a.transactionDate.getTime() - b.transactionDate.getTime(),
      );
      autoPeriodStart = sorted[0].transactionDate;
      autoPeriodEnd = sorted[sorted.length - 1].transactionDate;
    }

    // Create the statement + transactions in a single Prisma transaction
    // so we either get all-or-nothing. Avoids half-imported state.
    const statement = await this.prisma.$transaction(async (tx) => {
      const stmt = await tx.statement.create({
        data: {
          // Name precedence: explicit meta > derived from filename. Avoids
          // saving raw "march-statement-final-FINAL.csv" verbatim.
          statementName:
            meta.statementName?.trim() || nameFromFilename(file.originalname),
          bankName: meta.bankName ?? null,
          cardLast4: meta.cardLast4 ?? null,
          // Period precedence: explicit meta > derived from txn dates.
          periodStart: meta.periodStart
            ? new Date(meta.periodStart)
            : autoPeriodStart,
          periodEnd: meta.periodEnd
            ? new Date(meta.periodEnd)
            : autoPeriodEnd,
          filePath: path.basename(file.path),
          importedCount: normalized.length,
          skippedCount: skipped,
          userId,
        },
      });

      // createMany is much faster than looping individual creates.
      // It doesn't return the inserted rows, which is fine here.
      if (normalized.length > 0) {
        await tx.transaction.createMany({
          data: normalized.map((n) => {
            // Detect bank-side fees by merchant string. Same heuristic
            // used by the PDF parser so behaviour is consistent across
            // both upload paths.
            const isFee = looksLikeBankFee(n.merchant);
            return {
              amount: n.amount,
              merchant: n.merchant,
              // CSV may already have a category from the source — keep
              // it if present, otherwise auto-categorise fees.
              category:
                n.category ?? (isFee ? 'Bank Charges - FNB' : null),
              noMatchRequired: isFee,
              matched: isFee,
              description: null,
              transactionDate: n.transactionDate,
              cardLast4: n.cardLast4 ?? meta.cardLast4 ?? null,
              statementId: stmt.id,
              status: 'POSTED',
              userId,
            };
          }),
        });
      }

      return stmt;
    });

    // Auto-run reconciliation now that the new transactions are in the
    // DB. Covers the common workflow where users uploaded invoices
    // earlier in the month and were waiting for the statement to land.
    await this.runAutoReconForStatement(statement);

    // Fire-and-forget cardholder emails — targeted per user with their
    // still-unmatched transactions in the statement's period.
    void this.emailCardholdersAboutStatement(statement);

    return statement;
  }

  // Async upload wrapper. Persists the file, computes its hash, checks
  // for duplicates, creates a PROCESSING statement row, returns
  // immediately, and kicks off the parse in the background. The
  // background task marks the row COMPLETED or FAILED when done.
  private async createFromPdfUploadAsync(
    file: Express.Multer.File,
    meta: UploadStatementMeta,
    uploaderId: string,
  ) {
    // Compute SHA-256 of the file contents. Buffer-based so it works
    // for the ~30 MB statements we see. Any duplicate upload of the
    // exact same PDF gets rejected before we do any work.
    const crypto = await import('crypto');
    const fileBuffer = fs.readFileSync(file.path);
    const fileHash = crypto
      .createHash('sha256')
      .update(fileBuffer)
      .digest('hex');

    const duplicate = await this.prisma.statement.findFirst({
      where: {
        fileHash,
        // Include only COMPLETED / PROCESSING — if a previous attempt
        // FAILED, we allow retry (the user may have fixed something
        // out-of-band and wants another go).
        status: { in: ['COMPLETED', 'PROCESSING'] },
      },
      select: { id: true, statementName: true, status: true, createdAt: true },
    });
    if (duplicate) {
      // Clean up the just-uploaded file — no point keeping it.
      try { fs.unlinkSync(file.path); } catch { /* best effort */ }
      throw new BadRequestException(
        `This statement was already uploaded on ${duplicate.createdAt.toLocaleDateString('en-ZA')} ` +
          `as "${duplicate.statementName}" (status: ${duplicate.status.toLowerCase()}). ` +
          `Delete the existing one first if you want to re-import.`,
      );
    }

    // Create a placeholder statement immediately so the caller has an
    // id to poll against. importedCount = 0 for now — the background
    // task will update this when parse finishes.
    const placeholder = await this.prisma.statement.create({
      data: {
        statementName:
          meta.statementName?.trim() || nameFromFilename(file.originalname),
        bankName: meta.bankName ?? null,
        cardLast4: null,
        periodStart: meta.periodStart ? new Date(meta.periodStart) : null,
        periodEnd: meta.periodEnd ? new Date(meta.periodEnd) : null,
        filePath: path.basename(file.path),
        importedCount: 0,
        skippedCount: 0,
        status: 'PROCESSING',
        fileHash,
        userId: uploaderId,
      },
    });
    this.logger.log(
      `Async PDF upload accepted: statement ${placeholder.id} queued for background processing`,
    );

    // Fire the real work into the event loop. `setImmediate` lets the
    // controller's response go out first. Any thrown error is caught
    // and stored on the statement row so the frontend can surface it.
    setImmediate(() => {
      this.processPdfInBackground(placeholder.id, file, meta, uploaderId).catch(
        (err) => {
          this.logger.error(
            `Background processing failed for statement ${placeholder.id}: ${(err as Error).message}`,
          );
        },
      );
    });

    // Return the placeholder row to the caller. Client polls
    // /statements/:id/status until status flips.
    return placeholder;
  }

  // Runs the actual createFromPdfUpload logic inside a try/catch that
  // updates the statement row's status when done. On success, the
  // placeholder row is updated in place with the real parse results.
  // On failure, status flips to FAILED and errorMessage carries the reason.
  private async processPdfInBackground(
    statementId: string,
    file: Express.Multer.File,
    meta: UploadStatementMeta,
    uploaderId: string,
  ) {
    try {
      this.setProgress(statementId, 5, 'Reading PDF…');
      // Run the parse. createFromPdfUpload creates its own statement
      // row and attaches transactions / advances / recon to it. We
      // DON'T delete the placeholder first — if we did, the frontend's
      // polling loop would see NOT_FOUND for the gap between delete
      // and the new row being inserted and bail with the "statement
      // disappeared" error the user is seeing.
      // Pass the placeholder id in so the parser can report per-card
      // AI progress through to our in-memory tracker.
      const real = await this.createFromPdfUpload(
        file,
        meta,
        uploaderId,
        statementId,
      );

      this.setProgress(statementId, 80, 'Saving transactions and advances…');

      // Consolidate: re-parent everything from the real row to the
      // placeholder id (which is what the frontend has been polling),
      // copy over the parsed metadata, then delete the real row. One
      // DB transaction so a failure doesn't leave orphans.
      await this.prisma.$transaction(async (tx) => {
        await tx.transaction.updateMany({
          where: { statementId: real.id },
          data: { statementId },
        });
        await tx.cardAdvance.updateMany({
          where: { statementId: real.id },
          data: { statementId },
        });
        await tx.statement.update({
          where: { id: statementId },
          data: {
            statementName: real.statementName,
            bankName: real.bankName,
            periodStart: real.periodStart,
            periodEnd: real.periodEnd,
            filePath: real.filePath,
            importedCount: real.importedCount,
            skippedCount: real.skippedCount,
            status: 'COMPLETED',
            errorMessage: null,
          },
        });
        await tx.statement.delete({ where: { id: real.id } });
      });
      this.setProgress(statementId, 100, 'Done');
      // Keep the "100%" visible briefly so the frontend polling loop
      // sees it before we clear — then release the memory on a timer.
      setTimeout(() => this.clearProgress(statementId), 15000);
      this.logger.log(
        `Background processing completed: placeholder ${statementId} updated in-place (consolidated from ${real.id})`,
      );
    } catch (err) {
      this.setProgress(statementId, 100, `Failed: ${(err as Error).message.slice(0, 100)}`);
      setTimeout(() => this.clearProgress(statementId), 15000);
      this.logger.error(
        `PDF background processing FAILED for ${statementId}: ${(err as Error).message}`,
      );
      // Flip the placeholder to FAILED instead of deleting it — the
      // frontend's poll needs a row to query by id.
      try {
        await this.prisma.statement.update({
          where: { id: statementId },
          data: {
            status: 'FAILED',
            errorMessage: (err as Error).message.slice(0, 500),
          },
        });
      } catch (updateErr) {
        this.logger.error(
          `Could not mark ${statementId} as FAILED: ${(updateErr as Error).message}`,
        );
      }
    }
  }

  // ---------- PDF path ----------

  // Handle multi-card PDF statements (e.g. FNB business statement).
  // For each card section in the PDF:
  //   - look up the Card by last4
  //   - if missing, auto-create with cardholderName from the PDF
  //   - attribute transactions to Card.assignedUserId if set, else to
  //     the uploader (with `flagged: true` to signal manual review).
  private async createFromPdfUpload(
    file: Express.Multer.File,
    meta: UploadStatementMeta,
    uploaderId: string,
    // Optional id used ONLY for progress reporting back to the
    // in-memory tracker. The actual Statement row still gets created
    // inside createFromPdfUpload; the async wrapper consolidates it
    // onto the placeholder afterwards.
    progressReporterStatementId?: string,
  ) {
    // AI first, regex fallback. `advances` is a list of AI-classified
    // ADVANCE rows that need CardAdvance records (not Transactions).
    // The AI parser's own section-by-section progress gets rolled up
    // into the pipeline's 15–75% band.
    const { parsed, advances, source } = await this.parseStatementSmart(
      file.path,
      (fraction, message) => {
        if (!progressReporterStatementId) return;
        // AI section progress occupies pipeline 15% → 75%.
        const percent = 15 + fraction * 60;
        this.setProgress(progressReporterStatementId, percent, message);
      },
    );
    this.logger.log(
      `Statement parsed via ${source}: ${parsed.cards.length} cards, ${advances.length} advance(s)`,
    );

    let totalImported = 0;
    let totalSkipped = 0;
    const cardSummaries: Array<{
      last4: string;
      cardholderName: string;
      imported: number;
      assignedUserId: string | null;
      autoCreated: boolean;
    }> = [];

    // Compute min/max transaction dates across every card so we can
    // derive a tight period when the PDF header didn't give us one.
    const allTxnDates: Date[] = [];
    for (const c of parsed.cards) {
      for (const t of c.transactions) allTxnDates.push(t.date);
    }
    const autoPeriodStart =
      allTxnDates.length > 0
        ? new Date(Math.min(...allTxnDates.map((d) => d.getTime())))
        : null;
    const autoPeriodEnd =
      allTxnDates.length > 0
        ? new Date(Math.max(...allTxnDates.map((d) => d.getTime())))
        : null;

    // One DB transaction wraps the whole import — all-or-nothing.
    const statement = await this.prisma.$transaction(async (tx) => {
      // Create the parent Statement row first so we have its ID for the FK.
      const stmt = await tx.statement.create({
        data: {
          // Name precedence: explicit meta > clean filename. The old
          // "PDF statement X.pdf" prefix added noise without value.
          statementName:
            meta.statementName?.trim() || nameFromFilename(file.originalname),
          bankName: meta.bankName ?? null,
          cardLast4: null, // PDF spans multiple cards
          // Period precedence: explicit meta > min/max txn dates >
          // PDF header date as a last resort.
          periodStart:
            meta.periodStart
              ? new Date(meta.periodStart)
              : autoPeriodStart ?? parsed.statementDate ?? null,
          periodEnd:
            meta.periodEnd
              ? new Date(meta.periodEnd)
              : autoPeriodEnd ?? parsed.statementDate ?? null,
          filePath: path.basename(file.path),
          importedCount: 0, // updated after we know the total
          skippedCount: 0,
          userId: uploaderId,
        },
      });

      // Process each card section.
      for (const section of parsed.cards) {
        const result = await this.importCardSection(
          tx,
          section,
          stmt.id,
          uploaderId,
        );
        totalImported += result.imported;
        totalSkipped += result.skipped;
        cardSummaries.push({
          last4: section.last4,
          cardholderName: section.cardholderName,
          imported: result.imported,
          assignedUserId: result.assignedUserId,
          autoCreated: result.autoCreated,
        });
      }

      // Update final counts on the statement.
      return tx.statement.update({
        where: { id: stmt.id },
        data: { importedCount: totalImported, skippedCount: totalSkipped },
      });
    });

    this.logger.log(
      `PDF statement import: ${parsed.cards.length} cards, ${totalImported} txns imported, ${totalSkipped} skipped`,
    );

    // Account-level residual. The bank's "Transactions" figure on page 1
    // includes VAT on Fees, interest, admin charges and other things
    // that live OUTSIDE the per-card transaction tables. We create a
    // synthetic transaction for the difference so the dashboard total
    // matches the statement exactly. Only fires when we can read the
    // bank's stated total AND the residual is more than R 1 (avoids
    // floating-point noise creating spurious R 0.01 rows).
    if (parsed.bankStatedTotal != null) {
      const parsedNet = await this.prisma.transaction.aggregate({
        _sum: { amount: true },
        where: { statementId: statement.id },
      });
      // Advances live in a separate CardAdvance table (not Transaction),
      // but the bank's "Transactions" figure treats them as signed
      // credits that reduce the balance owed. To compute the residual
      // correctly we need to fold their signed contribution back in —
      // CardAdvance.amount is stored as a positive number by convention,
      // so we SUBTRACT it here to get the credit-side contribution.
      const advanceAgg = await this.prisma.cardAdvance.aggregate({
        _sum: { amount: true },
        where: { statementId: statement.id },
      });
      const advancesTotal = advanceAgg._sum.amount ?? 0;
      const capturedNet = (parsedNet._sum.amount ?? 0) - advancesTotal;
      const residual = parsed.bankStatedTotal - capturedNet;
      if (Math.abs(residual) > 1) {
        await this.prisma.transaction.create({
          data: {
            merchant: 'Account-level fees',
            description:
              'Bank-imposed charges (VAT on fees, interest, currency conversion, admin) that live outside individual card sections on the statement.',
            amount: residual,
            transactionDate: statement.periodEnd ?? new Date(),
            category: 'Bank Charges - FNB',
            statementId: statement.id,
            status: 'POSTED',
            // No card owner — this is an account-level charge. Fees
            // don't need a matching invoice and shouldn't show as
            // "unmatched" needing attention.
            noMatchRequired: true,
            matched: true,
            userId: uploaderId,
          },
        });
        this.logger.log(
          `Statement ${statement.id}: created Account-level fees row for R ${residual.toFixed(2)} residual (statement ${parsed.bankStatedTotal} - captured ${capturedNet.toFixed(2)})`,
        );
      } else {
        this.logger.log(
          `Statement ${statement.id}: net matches bank stated total exactly (${parsed.bankStatedTotal.toFixed(2)})`,
        );
      }
    }

    // Persist any advances the AI classified. Resolves each to a Card
    // by last4 (uses the same lookup helper used for transactions).
    // Fire per row rather than createMany so we can attach the right
    // cardId — advances need to point at a specific Card row.
    if (advances.length > 0) {
      for (const a of advances) {
        try {
          const card = await this.findCardByLast4(a.cardLast4);
          if (!card) {
            this.logger.warn(
              `Statement ${statement.id}: advance for last4=${a.cardLast4} skipped — no matching card`,
            );
            continue;
          }
          await this.prisma.cardAdvance.create({
            data: {
              cardId: card.id,
              amount: a.amount,
              occurredAt: a.date,
              sourceRef: a.sourceRef,
              statementId: statement.id,
              recordedById: uploaderId,
            },
          });
        } catch (err) {
          this.logger.warn(
            `Statement ${statement.id}: failed to persist advance for last4=${a.cardLast4}: ${(err as Error).message}`,
          );
        }
      }
      this.logger.log(
        `Statement ${statement.id}: persisted ${advances.length} advance record(s)`,
      );
    }

    // Auto-run reconciliation across the statement's period. Critical
    // for the multi-card case: each card belongs to a different user,
    // and they've been uploading receipts all month waiting for the
    // statement.
    await this.runAutoReconForStatement(statement);

    // Then email each cardholder with their still-unmatched transactions
    // from this statement. Fire-and-forget so a mail hiccup doesn't
    // change the upload response.
    void this.emailCardholdersAboutStatement(statement);

    return {
      ...statement,
      cards: cardSummaries, // returned to UI so admin can see what happened
      warnings: parsed.warnings,
    };
  }

  // Auto-reconciliation hook: called after every statement upload.
  // Derives the period from the statement (periodStart/periodEnd if
  // present, otherwise widens to a generous month-around fallback so
  // the matcher still has something to chew on) and triggers an org-
  // wide recon run. Failures here are logged but never bubble up — the
  // statement import itself has already succeeded by this point.
  private async runAutoReconForStatement(statement: {
    id: string;
    periodStart: Date | null;
    periodEnd: Date | null;
  }): Promise<void> {
    let from: Date;
    let to: Date;

    if (statement.periodStart && statement.periodEnd) {
      from = statement.periodStart;
      to = statement.periodEnd;
    } else {
      // Fall back to the min/max transaction date actually stored
      // against the statement. Worst-case (statement has no rows), we
      // just skip — there's nothing to match anyway.
      const range = await this.prisma.transaction.aggregate({
        where: { statementId: statement.id },
        _min: { transactionDate: true },
        _max: { transactionDate: true },
      });
      if (!range._min.transactionDate || !range._max.transactionDate) {
        this.logger.log(
          `Auto-recon skipped — statement ${statement.id} has no transactions to anchor a period.`,
        );
        return;
      }
      from = range._min.transactionDate;
      to = range._max.transactionDate;
    }

    // Widen by ±7 days so invoices uploaded a few days before/after
    // the statement's stated period still get a shot. Banks often
    // cut off mid-month and users date invoices to "today" not "the
    // bank's reporting boundary".
    const widenedFrom = new Date(from);
    widenedFrom.setDate(widenedFrom.getDate() - 7);
    const widenedTo = new Date(to);
    widenedTo.setDate(widenedTo.getDate() + 7);

    try {
      const result = await this.reconciliation.reconcileForPeriod({
        from: widenedFrom,
        to: widenedTo,
      });
      this.logger.log(
        `Auto-recon after statement ${statement.id}: ${result.newlyMatched} matched, ${result.stillUnmatched} still unmatched`,
      );
    } catch (err) {
      this.logger.error(
        `Auto-recon failed for statement ${statement.id}: ${(err as Error).message}`,
      );
    }
  }

  // Import one card section. Returns counts and metadata for the summary.
  // Receives a Prisma transaction client so it joins the outer atomic op.
  private async importCardSection(
    tx: Parameters<Parameters<PrismaService['$transaction']>[0]>[0],
    section: ParsedCardSection,
    statementId: string,
    uploaderId: string,
  ) {
    // 1. Find or auto-create the Card.
    //
    // Normalise FIRST so the lookup matches existing cards even if the
    // statement formatting changed between months (extra whitespace,
    // *-padded numbers, etc.).
    const normalisedLast4 = normaliseLast4(section.last4);
    const normalisedMasked =
      normaliseMaskedNumber(section.maskedNumber) ?? section.maskedNumber;
    const normalisedName = normaliseCardholderName(section.cardholderName);

    // Lookup priority — cardholder name is the primary identity, last4
    // is the secondary signal. This fixes two real-world issues:
    //   1. Same person's card gets re-issued with a different last4 →
    //      we should still find their card (name match).
    //   2. Multiple different cardholders happen to share a last4 →
    //      we must NOT collapse them (name breaks the tie).
    let card = null as
      | Awaited<ReturnType<typeof tx.card.findFirst>>
      | null;

    // (1) Best match: last4 AND cardholderName together.
    if (normalisedLast4 && normalisedName) {
      card = await tx.card.findFirst({
        where: {
          last4: normalisedLast4,
          cardholderName: {
            equals: section.cardholderName,
            mode: 'insensitive',
          },
        },
      });
    }

    // (2) Fall back to cardholderName alone (last4 rotated but the
    //     person is the same). Only used when we can uniquely resolve.
    if (!card && normalisedName) {
      const nameMatches = await tx.card.findMany({
        where: {
          cardholderName: {
            equals: section.cardholderName,
            mode: 'insensitive',
          },
        },
      });
      if (nameMatches.length === 1) {
        card = nameMatches[0];
      }
      // If multiple cards match this name (person has more than one
      // card), we can't safely pick — fall through to creating a new
      // one or matching by last4 below.
    }

    // (3) Legacy fallback: last4 alone. Only used when we can uniquely
    //     resolve AND the existing card has no cardholder yet (so
    //     we're filling in a previously-anonymous row).
    if (!card && normalisedLast4) {
      const last4Matches = await tx.card.findMany({
        where: { last4: normalisedLast4 },
      });
      // Prefer the one with no cardholder (previously-orphaned card
      // that this statement is filling in). Otherwise skip so we
      // create a new one rather than reattaching to someone else's.
      const orphan = last4Matches.find((c) => !c.cardholderName);
      if (orphan) card = orphan;
    }

    // (4) Very last resort: maskedNumber. Rarely useful since two
    //     cards from the same BIN share this, but doesn't hurt to
    //     check for legacy rows that only have the masked number set.
    if (!card && normalisedMasked && !normalisedLast4) {
      card = await tx.card.findFirst({
        where: { maskedNumber: normalisedMasked },
      });
    }

    let autoCreated = false;
    if (!card) {
      card = await tx.card.create({
        data: {
          cardName: section.cardholderName || `Card ending ${normalisedLast4 ?? section.last4}`,
          cardholderName: section.cardholderName || null,
          maskedNumber: normalisedMasked,
          last4: normalisedLast4,
          // Seed the credit limit from the parsed statement — the PDF
          // usually prints it near the card header. Nullable if the
          // parser couldn't find it; admin can fill it in later.
          creditLimit: section.creditLimit,
          // assignedUserId stays null — admin must assign later.
        },
      });
      autoCreated = true;
      this.logger.log(
        `Auto-created Card last4=${normalisedLast4 ?? '?'} (${section.cardholderName})${section.creditLimit ? ` · limit R${section.creditLimit.toFixed(0)}` : ''}`,
      );
    } else if (
      // Existing card but no credit limit set — auto-fill from the
      // fresh statement so the live-spend tracker has something to
      // compare against. Never overwrite an existing manually-set
      // value; the admin's number wins.
      card.creditLimit == null &&
      section.creditLimit != null
    ) {
      card = await tx.card.update({
        where: { id: card.id },
        data: { creditLimit: section.creditLimit },
      });
      this.logger.log(
        `Backfilled credit limit for card last4=${normalisedLast4} → R${section.creditLimit.toFixed(0)}`,
      );
    }

    // 2. Decide who owns these transactions.
    //    Assigned user if known; otherwise uploader, flagged for review.
    const ownerUserId = card.assignedUserId ?? uploaderId;
    const needsAssignment = card.assignedUserId === null;

    // 3. Insert all transactions for this card. createMany is fast.
    let imported = 0;
    let skipped = 0;
    if (section.transactions.length > 0) {
      const result = await tx.transaction.createMany({
        data: section.transactions.map((t) => ({
          amount: t.amount,
          merchant: t.merchant,
          description: t.location,
          // Bank-side fees (Int Pymt Fee, FX conversion, service
          // charges, VAT on fees, etc.) get auto-categorised to the
          // FFG chart-of-accounts "Bank Charges - FNB" bucket so they
          // flow into reports without a human touching them. Everything
          // else stays uncategorised — gets a category from the matched
          // invoice during reconciliation.
          category: t.isFee ? 'Bank Charges - FNB' : null,
          // Fees never need a matching invoice. This flag tells the
          // recon engine to skip them and the Reports > Unmatched tab
          // to filter them out.
          noMatchRequired: t.isFee,
          // Marking fees as already "matched" semantically signals
          // "no further action needed". The matchedAt timestamp stays
          // null so it's obvious nobody actually matched a real receipt.
          matched: t.isFee,
          transactionDate: t.date,
          // Use the normalised last4 so transactions match the same
          // value stored on the Card row — important for the dedup
          // lookup on the NEXT statement upload.
          cardLast4: normalisedLast4 ?? section.last4,
          statementId,
          status: 'POSTED',
          // Flag transactions on unassigned cards so admin can route
          // them — except auto-handled fees, which don't need routing
          // because no one's chasing a receipt for them.
          flagged: needsAssignment && !t.isFee,
          userId: ownerUserId,
        })),
      });
      imported = result.count;
    }

    return {
      imported,
      skipped,
      assignedUserId: card.assignedUserId,
      autoCreated,
    };
  }

  // ---------- CSV helpers ----------

  // Read a CSV file from disk into an array of row objects.
  private parseCsv(filePath: string): Promise<CsvRow[]> {
    return new Promise((resolve, reject) => {
      const results: CsvRow[] = [];
      fs.createReadStream(filePath)
        .pipe(csv())
        .on('data', (row: CsvRow) => results.push(row))
        .on('end', () => resolve(results))
        .on('error', reject);
    });
  }

  // Inspect the CSV headers and map each one of our logical columns
  // ("date", "merchant", "amount", ...) to the actual column name in
  // this particular CSV. Returns undefined for missing-optional columns.
  private buildHeaderMap(headers: string[]) {
    const lowerToOriginal = new Map<string, string>();
    for (const h of headers) lowerToOriginal.set(h.trim().toLowerCase(), h);

    function find(synonyms: string[]): string | undefined {
      for (const syn of synonyms) {
        const original = lowerToOriginal.get(syn);
        if (original) return original;
      }
      return undefined;
    }

    return {
      date: find(HEADER_SYNONYMS.date),
      merchant: find(HEADER_SYNONYMS.merchant),
      amount: find(HEADER_SYNONYMS.amount),
      category: find(HEADER_SYNONYMS.category),
      cardLast4: find(HEADER_SYNONYMS.cardLast4),
    };
  }

  // Turn one raw CSV row into a NormalizedTxn, or return null if the
  // row doesn't have enough valid data to import.
  private normalizeRow(
    row: CsvRow,
    map: ReturnType<typeof this.buildHeaderMap>,
  ): NormalizedTxn | null {
    if (!map.date || !map.merchant || !map.amount) return null;

    const rawDate = row[map.date]?.trim();
    const rawMerchant = row[map.merchant]?.trim();
    const rawAmount = row[map.amount]?.trim();

    if (!rawDate || !rawMerchant || !rawAmount) return null;

    const date = this.parseDate(rawDate);
    if (!date) return null;

    const amount = this.parseAmount(rawAmount);
    if (amount === null) return null;

    return {
      amount,
      merchant: rawMerchant,
      category: map.category ? (row[map.category]?.trim() || null) : null,
      cardLast4: map.cardLast4
        ? (row[map.cardLast4]?.trim().slice(-4) || null)
        : null,
      transactionDate: date,
    };
  }

  // Reuses the same date heuristics as the invoice parser.
  private parseDate(s: string): Date | null {
    // ISO first: 2024-03-15
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));

    // DD/MM/YYYY (common in ZA/EU)
    const dmy = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
    if (dmy) {
      let y = Number(dmy[3]);
      if (y < 100) y += 2000;
      return new Date(y, Number(dmy[2]) - 1, Number(dmy[1]));
    }

    // Fall back to JS Date parsing for anything else.
    const fallback = new Date(s);
    return isNaN(fallback.getTime()) ? null : fallback;
  }

  // Parse amounts like "1,234.56", "(123.45)" for negatives, "R 99.00".
  private parseAmount(s: string): number | null {
    const isNegative = /^\(.*\)$/.test(s.trim()); // accountancy negative
    const cleaned = s
      .replace(/[()\s]/g, '')
      .replace(/[^0-9.\-]/g, '');
    if (!cleaned) return null;
    const n = parseFloat(cleaned);
    if (isNaN(n)) return null;
    return isNegative ? -Math.abs(n) : n;
  }
}
