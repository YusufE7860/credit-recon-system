// Shared helper that enforces the universal invoice invariant:
//
//     subtotal + vat = total   (±R 0.05 for rounding)
//
// Every code path that writes an Invoice's total / subtotal / vat
// MUST route through reconcileInvoiceAmounts() so we never persist
// internally-inconsistent amounts. This includes:
//
//   - The AI extractor (Claude vision output)
//   - The legacy Tesseract + regex parser
//   - Admin / owner override edits (invoices.service.update)
//   - Any future import source (CSV, API, etc.)
//
// Why one helper and not per-call-site logic?
// SA thermal slips frequently mis-label their fields — "Subtotal" on
// a Burger King slip is actually the inclusive total, and "Net Total"
// is the pre-VAT amount. The AI gets confused by the labels; the
// regex parser gets confused by column alignment; even a human
// entering values manually can transpose them. Having one chokepoint
// means we add new heuristics once and every code path picks them up.
//
// The helper never ERRORS on inconsistent input — it heals it.
// Failing an upload because the AI returned subtotal=349.60 total=304
// would be a worse UX than silently correcting the swap.

export interface InvoiceAmounts {
  total: number | null;
  subtotal: number | null;
  vat: number | null;
}

export interface ReconcileResult extends InvoiceAmounts {
  // True when we made a correction; the caller can log it.
  corrected: boolean;
  // Short tag describing what was done — used for logs/audit.
  correctionKind:
    | 'none'
    | 'swap-total-subtotal'
    | 'derived-subtotal'
    | 'derived-vat'
    | 'derived-total'
    | 'clamped-vat'
    | 'reset-impossible';
}

// Tolerance for the subtotal + vat = total identity. Receipts round
// VAT to the nearest cent per line; cumulative error on a typical
// 6-line restaurant bill stays under R 0.10. We allow R 0.05 — strict
// enough to catch real mismatches, loose enough to let rounding slide.
const EQUALITY_TOLERANCE = 0.05;

// South Africa's standard VAT rate. Used as a sanity check: if the
// "vat" the AI reported is wildly inconsistent with 15% of subtotal,
// we recompute rather than trust the suspicious number.
const SA_VAT_RATE = 0.15;

export function reconcileInvoiceAmounts(
  input: InvoiceAmounts,
): ReconcileResult {
  const { total, subtotal, vat } = input;

  // Case A: nothing to reconcile.
  if (total == null && subtotal == null && vat == null) {
    return { ...input, corrected: false, correctionKind: 'none' };
  }

  // Case B: all three present.
  if (total != null && subtotal != null && vat != null) {
    // B1: identity holds — nothing to do.
    if (Math.abs(subtotal + vat - total) <= EQUALITY_TOLERANCE) {
      return { ...input, corrected: false, correctionKind: 'none' };
    }
    // B2: classic SWAP pattern — "Subtotal" on the receipt was really
    // the inclusive amount (Burger King / KFC style). Two variants we
    // accept:
    //   B2a — strict: subtotal > total AND subtotal ≈ total + vat
    //         (the AI returned the correct VAT too, just swapped the
    //         other two values)
    //   B2b — VAT-aware: subtotal > total AND (subtotal - total) ≈
    //         15% of total. This catches the common case where the AI
    //         also got the VAT wrong (returned a slightly off value),
    //         so B2a's strict identity check fails — but the two
    //         amounts themselves still exhibit the classic pre-vs-post
    //         VAT relationship. In that case we trust subtotal as the
    //         real inclusive total, treat total as the pre-VAT amount,
    //         and recompute VAT fresh from the SA 15% rate.
    if (subtotal > total) {
      if (Math.abs(subtotal - (total + vat)) <= EQUALITY_TOLERANCE) {
        return {
          total: subtotal,
          subtotal: total,
          vat,
          corrected: true,
          correctionKind: 'swap-total-subtotal',
        };
      }
      const impliedVat = subtotal - total;
      const expectedVat = total * SA_VAT_RATE;
      // Within 2% of 15%-of-total catches typical cent rounding on the
      // receipt + any R-level sloppiness in the AI's extracted vat value.
      if (Math.abs(impliedVat - expectedVat) <= Math.max(0.5, total * 0.02)) {
        return {
          total: subtotal,
          subtotal: total,
          vat: round2(impliedVat),
          corrected: true,
          correctionKind: 'swap-total-subtotal',
        };
      }
    }
    // B3: VAT looks garbage (not ~15% of subtotal AND not ~15/115 of
    // total). Recompute from the numbers that make sense.
    const vatFromSub = subtotal * SA_VAT_RATE;
    const vatFromTot = total * (SA_VAT_RATE / (1 + SA_VAT_RATE));
    const vatLooksRight =
      Math.abs(vat - vatFromSub) < 1 || Math.abs(vat - vatFromTot) < 1;
    if (!vatLooksRight) {
      // Prefer total as truth (it's what the card was charged).
      // Derive subtotal and vat to match SA 15% rate.
      const derivedSub = round2(total / (1 + SA_VAT_RATE));
      const derivedVat = round2(total - derivedSub);
      return {
        total,
        subtotal: derivedSub,
        vat: derivedVat,
        corrected: true,
        correctionKind: 'clamped-vat',
      };
    }
    // B4: identity doesn't hold but neither B2 nor B3 matched — trust
    // total (it hits the card), recompute subtotal from VAT.
    return {
      total,
      subtotal: round2(total - vat),
      vat,
      corrected: true,
      correctionKind: 'derived-subtotal',
    };
  }

  // Case C: only total present → derive subtotal + vat at 15%.
  if (total != null && subtotal == null && vat == null) {
    const derivedSub = round2(total / (1 + SA_VAT_RATE));
    const derivedVat = round2(total - derivedSub);
    return {
      total,
      subtotal: derivedSub,
      vat: derivedVat,
      corrected: true,
      correctionKind: 'derived-vat',
    };
  }

  // Case D: total + vat present, subtotal missing.
  if (total != null && vat != null && subtotal == null) {
    return {
      total,
      subtotal: round2(total - vat),
      vat,
      corrected: true,
      correctionKind: 'derived-subtotal',
    };
  }

  // Case E: total + subtotal present, vat missing.
  if (total != null && subtotal != null && vat == null) {
    return {
      total,
      subtotal,
      vat: round2(Math.max(0, total - subtotal)),
      corrected: true,
      correctionKind: 'derived-vat',
    };
  }

  // Case F: subtotal + vat present, total missing.
  if (subtotal != null && vat != null && total == null) {
    return {
      total: round2(subtotal + vat),
      subtotal,
      vat,
      corrected: true,
      correctionKind: 'derived-total',
    };
  }

  // Case G: only subtotal present → treat as inclusive, split out VAT.
  if (subtotal != null && total == null && vat == null) {
    // Ambiguous: is the single number pre- or post-VAT? Per the
    // golden rule (whatever hits the card is the total), we treat
    // the lone figure as total if the receipt was a till slip.
    // Without more context we can't know — assume it IS the total
    // and derive the others. Safer than the alternative because the
    // reconciler matches on total.
    const derivedSub = round2(subtotal / (1 + SA_VAT_RATE));
    const derivedVat = round2(subtotal - derivedSub);
    return {
      total: subtotal,
      subtotal: derivedSub,
      vat: derivedVat,
      corrected: true,
      correctionKind: 'derived-vat',
    };
  }

  // Case H: only vat present — can't derive anything sensibly.
  // Leave as-is; manual review will be needed.
  return {
    ...input,
    corrected: false,
    correctionKind: 'reset-impossible',
  };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
