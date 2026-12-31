export type FinancialArithmeticStatus = 'consistent' | 'mismatch' | 'currency_mismatch';

export interface FinancialArithmeticOperand {
  readonly label: string;
  readonly amount: number;
  readonly currency: string | null;
}

export interface FinancialArithmeticCheck {
  readonly id: string;
  readonly label: string;
  readonly formula: string;
  readonly status: FinancialArithmeticStatus;
  readonly operands: readonly FinancialArithmeticOperand[];
  readonly expectedAmount: number | null;
  readonly reportedAmount: number | null;
  /** Positive means the reported amount is overstated; negative means understated. */
  readonly difference: number | null;
  readonly currency: string | null;
  readonly message: string;
}

export interface FinancialReportingPeriodCoverage {
  readonly period: string;
  readonly hasGrossProfit: boolean;
  readonly hasNetSales: boolean;
  readonly hasCostOfGoodsSold: boolean;
  readonly missingGrossProfitInputs: readonly string[];
}

export type TaxTreatmentIndicator =
  | 'tax_amount_reported'
  | 'tax_rate_reported'
  | 'taxable_base_reported'
  | 'tax_details_missing'
  | 'tax_inclusive_claimed'
  | 'tax_exclusive_claimed'
  | 'tax_exemption_claimed'
  | 'zero_rated_claimed'
  | 'reverse_charge_claimed'
  | 'no_tax_claimed'
  | 'conflicting_tax_treatment_claims';

export interface DeterministicTaxTreatment {
  readonly status: 'not_indicated' | 'details_incomplete' | 'details_reported' | 'special_treatment_claimed' | 'conflicting_claims';
  readonly indicators: readonly TaxTreatmentIndicator[];
  readonly warnings: readonly string[];
  readonly questions: readonly string[];
}

export type PaymentStatusClaim = 'paid' | 'partially_paid' | 'pending' | 'unpaid' | 'approved';

export type PaymentStatusIndicator =
  | 'payment_status_paid_claimed'
  | 'payment_status_partially_paid_claimed'
  | 'payment_status_pending_claimed'
  | 'payment_status_unpaid_claimed'
  | 'payment_approval_only'
  | 'generic_pending_status_ambiguous'
  | 'amount_paid_reported'
  | 'balance_due_reported'
  | 'payment_amounts_reconciled'
  | 'potential_overpayment'
  | 'payment_status_amount_conflict'
  | 'draft_payment_assertion_unsupported';

export interface DeterministicPaymentAssessment {
  readonly status: 'not_indicated' | 'reported_unverified' | 'amounts_reconciled' | 'mismatch_detected' | 'potential_overpayment' | 'ambiguous' | 'conflicting_claims';
  readonly reportedStatus: PaymentStatusClaim | null;
  readonly indicators: readonly PaymentStatusIndicator[];
  readonly warnings: readonly string[];
  readonly questions: readonly string[];
}

export interface DeterministicFinancialChecks {
  readonly status: 'mismatch_detected' | 'no_mismatch_detected' | 'not_assessed';
  readonly taxTreatment: DeterministicTaxTreatment;
  readonly paymentAssessment: DeterministicPaymentAssessment;
  readonly calculations: readonly FinancialArithmeticCheck[];
  readonly reportingPeriodProvided: boolean;
  readonly reportingPeriods: readonly string[];
  readonly periodCoverage: readonly FinancialReportingPeriodCoverage[];
  readonly contextWarnings: readonly string[];
}

type AmountKey =
  | 'netSales' | 'grossSales' | 'returns' | 'costOfGoodsSold'
  | 'grossProfit' | 'operatingExpenses' | 'operatingProfit'
  | 'subtotal' | 'taxableAmount' | 'tax' | 'discount' | 'shipping' | 'invoiceTotal'
  | 'amountPaid' | 'balanceDue';

interface ParsedAmount {
  readonly key: AmountKey;
  readonly label: string;
  readonly amount: number;
  readonly currency: string | null;
}

interface ParsedInvoiceLineItem {
  readonly index: number;
  readonly description: string | null;
  readonly quantity: number;
  readonly unitPrice: ParsedAmount;
  readonly reportedAmount: ParsedAmount | null;
}

interface InvoiceLineItemAnalysis {
  readonly calculations: readonly FinancialArithmeticCheck[];
  readonly contextWarnings: readonly string[];
}

const amountPatterns: readonly {
  readonly key: AmountKey;
  readonly label: string;
  readonly pattern: RegExp;
}[] = [
  { key: 'netSales', label: 'net sales', pattern: /\bnet\s+sales\b/gi },
  { key: 'grossSales', label: 'gross sales', pattern: /\bgross\s+sales\b/gi },
  { key: 'returns', label: 'returns and refunds', pattern: /\b(?:sales\s+returns|returns\s+and\s+refunds|returns|refunds)\b/gi },
  { key: 'costOfGoodsSold', label: 'cost of goods sold', pattern: /\b(?:cost\s+of\s+goods\s+sold|cogs)\b/gi },
  { key: 'grossProfit', label: 'reported gross profit', pattern: /\breported\s+gross\s+profit\b/gi },
  { key: 'grossProfit', label: 'gross profit', pattern: /(?<!reported\s)\bgross\s+profit\b/gi },
  { key: 'operatingExpenses', label: 'operating expenses', pattern: /\boperating\s+expenses\b/gi },
  { key: 'operatingProfit', label: 'reported operating profit', pattern: /\breported\s+operating\s+profit\b/gi },
  { key: 'operatingProfit', label: 'operating profit', pattern: /(?<!reported\s)\boperating\s+profit\b/gi },
  { key: 'subtotal', label: 'subtotal', pattern: /\bsubtotal\b/gi },
  { key: 'taxableAmount', label: 'taxable amount', pattern: /\b(?:taxable\s+amount|taxable\s+base)\b/gi },
  { key: 'tax', label: 'tax amount', pattern: /\b(?:(?:GST|VAT)(?:\s+(?:amount|value|total))?|tax(?:\s+amount)?)(?!\s+rate)\b/gi },
  { key: 'discount', label: 'discount', pattern: /\bdiscount\b/gi },
  { key: 'shipping', label: 'shipping or delivery', pattern: /\b(?:shipping|delivery\s+charge)\b/gi },
  { key: 'amountPaid', label: 'amount paid', pattern: /\b(?:amount\s+paid|paid\s+amount|total\s+paid|amount\s+received|payments?\s+received|advance\s+paid)\b/gi },
  { key: 'balanceDue', label: 'balance due', pattern: /\b(?:balance\s+due|outstanding\s+balance|amount\s+outstanding|remaining\s+balance|unpaid\s+balance)\b/gi },
  { key: 'invoiceTotal', label: 'invoice total', pattern: /\b(?:invoice\s+total|grand\s+total|total\s+amount|amount\s+due|total\s+due)\b/gi },
];

const amountAfterLabel =
  /^\s*(?:(?:is|are|was|were|of|at|as|equals?|reported\s+as)\s+|[:=]\s*)?(INR|Rs\.?|rupees|₹|USD|US\$|EUR|€|GBP|£|JPY|¥|\$)?\s*([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)/i;

export function analyzeFinancialArithmetic(
  text: string,
  lineItemSourceText = text,
  paymentSourceText = text,
): DeterministicFinancialChecks {
  const amounts = extractAmounts(text);
  const calculations: FinancialArithmeticCheck[] = [];
  const get = (key: AmountKey) => amounts.get(key);

  const netSales = get('netSales');
  const grossSales = get('grossSales');
  const returns = get('returns');
  const cogs = get('costOfGoodsSold');
  const grossProfit = get('grossProfit');
  const operatingExpenses = get('operatingExpenses');
  const operatingProfit = get('operatingProfit');
  const subtotal = get('subtotal');
  const tax = get('tax');
  const taxableAmount = get('taxableAmount');
  const taxRate = extractTaxRate(text);
  const discount = get('discount');
  const shipping = get('shipping');
  const invoiceTotal = get('invoiceTotal');
  const taxTreatment = analyzeTaxTreatment(text, { subtotal, tax, taxableAmount, invoiceTotal }, taxRate);
  const paymentAmounts = extractAmounts(paymentSourceText);
  const amountPaid = paymentAmounts.get('amountPaid');
  const balanceDue = paymentAmounts.get('balanceDue');
  const paymentInvoiceTotal = extractExplicitInvoiceTotal(paymentSourceText);
  const paymentCurrenciesAreComparable = hasExplicitMatchingCurrency(
    [amountPaid, balanceDue, paymentInvoiceTotal].filter(
      (amount): amount is ParsedAmount => amount !== undefined,
    ),
  );
  if (amountPaid && balanceDue && paymentInvoiceTotal && paymentCurrenciesAreComparable) {
    calculations.push(compareAmounts({
      id: 'payment-reconciliation',
      label: 'Payment reconciliation',
      formula: 'amount paid + balance due',
      operands: [amountPaid, balanceDue],
      expectedAmount: amountPaid.amount + balanceDue.amount,
      reported: paymentInvoiceTotal,
    }));
  }
  const paymentReconciliation = calculations.find((item) => item.id === 'payment-reconciliation');
  const paymentAssessment = analyzePaymentAssessment(
    paymentSourceText,
    { amountPaid, balanceDue, invoiceTotal: paymentInvoiceTotal },
    paymentReconciliation,
    paymentCurrenciesAreComparable,
  );

  if (grossSales && returns && netSales) {
    calculations.push(compareAmounts({
      id: 'net-sales',
      label: 'Net sales',
      formula: 'gross sales − returns and refunds',
      operands: [grossSales, returns],
      expectedAmount: grossSales.amount - returns.amount,
      reported: netSales,
    }));
  }

  const grossProfitCurrencyConflict = Boolean(netSales && cogs &&
    netSales.currency && cogs.currency && netSales.currency !== cogs.currency);
  let calculatedGrossProfit: number | null = null;
  if (netSales && cogs) {
    if (grossProfitCurrencyConflict) {
      const operands: FinancialArithmeticOperand[] = [netSales, cogs].map((amount) => ({
        label: amount.label,
        amount: amount.amount,
        currency: amount.currency,
      }));
      calculations.push({
        id: 'gross-profit',
        label: 'Gross profit',
        formula: 'net sales − cost of goods sold',
        status: 'currency_mismatch',
        operands: grossProfit ? [...operands, {
          label: grossProfit.label,
          amount: grossProfit.amount,
          currency: grossProfit.currency,
        }] : operands,
        expectedAmount: null,
        reportedAmount: grossProfit?.amount ?? null,
        difference: null,
        currency: null,
        message: 'Gross profit was not calculated because net sales and cost of goods sold are stated in different currencies. Do not compare or add these amounts without an explicit conversion rate and date.',
      });
    } else {
      calculatedGrossProfit = roundMoney(netSales.amount - cogs.amount);
      if (grossProfit) {
        calculations.push(compareAmounts({
          id: 'gross-profit',
          label: 'Gross profit',
          formula: 'net sales − cost of goods sold',
          operands: [netSales, cogs],
          expectedAmount: calculatedGrossProfit,
          reported: grossProfit,
        }));
      }
    }
  }
  if (!grossProfitCurrencyConflict && operatingExpenses && operatingProfit &&
    (calculatedGrossProfit !== null || grossProfit)) {
    const calculated = calculatedGrossProfit ?? grossProfit!.amount;
    const grossProfitOperand: ParsedAmount = calculatedGrossProfit !== null
      ? {
          key: 'grossProfit',
          label: 'calculated gross profit',
          amount: calculatedGrossProfit,
          currency: netSales?.currency ?? cogs?.currency ?? grossProfit?.currency ?? null,
        }
      : grossProfit!;
    calculations.push(compareAmounts({
      id: 'operating-profit',
      label: 'Operating profit',
      formula: 'gross profit − operating expenses',
      operands: [grossProfitOperand, operatingExpenses],
      expectedAmount: calculated - operatingExpenses.amount,
      reported: operatingProfit,
    }));
  }

  if (taxableAmount && tax && taxRate !== null) {
    calculations.push(compareAmounts({
      id: 'tax-amount',
      label: 'Tax amount',
      formula: 'taxable amount × tax rate',
      operands: [taxableAmount],
      expectedAmount: taxableAmount.amount * taxRate / 100,
      reported: tax,
    }));
  }

  const hasUnitemizedInvoiceCharges = /\b(?:other\s+charges|service\s+charge|handling\s+charge|freight|surcharge)\b/i.test(text);
  const taxAlreadyIncluded = /\b(?:tax[- ]inclusive|inclusive\s+of\s+(?:gst|vat|tax)|(?:gst|vat|tax)\s+included\s+in\s+(?:the\s+)?(?:subtotal|total|price))\b/i.test(text);
  if (subtotal && tax && invoiceTotal && !hasUnitemizedInvoiceCharges && !taxAlreadyIncluded) {
    const operands: ParsedAmount[] = [subtotal, tax];
    let expected = subtotal.amount + tax.amount;
    if (discount) {
      operands.push(discount);
      expected -= discount.amount;
    }
    if (shipping) {
      operands.push(shipping);
      expected += shipping.amount;
    }
    calculations.push(compareAmounts({
      id: 'invoice-total',
      label: 'Invoice total',
      formula: 'subtotal + tax − discount + shipping/delivery (where supplied)',
      operands,
      expectedAmount: expected,
      reported: invoiceTotal,
    }));
  }

  const lineItemAnalysis = analyzeInvoiceLineItems(lineItemSourceText, subtotal);
  calculations.push(...lineItemAnalysis.calculations);

  const financialAmountsPresent = [...amounts.keys()].some((key) =>
    key !== 'amountPaid' && key !== 'balanceDue');
  const reportingPeriods = extractReportingPeriods(text);
  const periodCoverage = analyzeReportingPeriodCoverage(text, reportingPeriods);
  const reportingPeriodProvided = reportingPeriods.length > 0 || hasReportingPeriod(text);
  const contextWarnings: string[] = [];
  if (financialAmountsPresent && !reportingPeriodProvided) {
    contextWarnings.push(
      'No reporting period or invoice date was identified. Confirm the relevant financial year, quarter, month, or document date before comparing records.',
    );
  }
  if (financialAmountsPresent && reportingPeriods.length > 1) {
    contextWarnings.push(
      'Multiple reporting periods were detected (' + reportingPeriods.join('; ') + '). Keep each report period-scoped: a figure from one period is not evidence for another. Compare each gross-profit figure only with net sales and cost of goods sold from the same period, and request missing same-period source figures before accepting cross-period conclusions.',
    );
  }
  for (const coverage of periodCoverage) {
    if (coverage.missingGrossProfitInputs.length > 0) {
      contextWarnings.push(
        coverage.period + ' has a reported gross-profit figure but is missing period-matched ' +
          coverage.missingGrossProfitInputs.join(' and ') +
          '. Obtain those source figures for ' + coverage.period + ' specifically; do not reuse amounts from another period.',
      );
    }
  }
  if (financialAmountsPresent && [...amounts.values()].every((amount) => amount.currency === null)) {
    contextWarnings.push(
      'No currency was explicitly identified. Arithmetic assumes the compared amounts use the same currency and unit.',
    );
  }

  if (financialAmountsPresent && [...amounts.values()].some((amount) => amount.currency === null) &&
    [...amounts.values()].some((amount) => amount.currency !== null)) {
    contextWarnings.push('Currency is missing from one or more labelled amounts. Confirm that all compared figures use the same currency and unit.');
  }
  if (taxRate !== null && tax && !taxableAmount) {
    contextWarnings.push('Tax rate was provided, but no explicit taxable base was identified. Tax was not recalculated.');
  }
  if (hasUnitemizedInvoiceCharges) {
    contextWarnings.push('Invoice total was not checked because additional charges were mentioned but not individually identified.');
  }
  if (taxAlreadyIncluded) {
    contextWarnings.push('Invoice total was not checked because tax may already be included in the subtotal.');
  }
  contextWarnings.push(...lineItemAnalysis.contextWarnings);
  contextWarnings.push(...taxTreatment.warnings);
  contextWarnings.push(...paymentAssessment.warnings);
  const hasMismatch = calculations.some((calculation) =>
    calculation.status === 'mismatch' || calculation.status === 'currency_mismatch') ||
    paymentAssessment.status === 'mismatch_detected' ||
    paymentAssessment.status === 'conflicting_claims';
  return {
    status: hasMismatch
      ? 'mismatch_detected'
      : calculations.length === 0
        ? 'not_assessed'
        : 'no_mismatch_detected',
    calculations,
    taxTreatment,
    paymentAssessment,
    reportingPeriodProvided,
    reportingPeriods,
    periodCoverage,
    contextWarnings,
  };
}


const quantityLabelPattern = /\b(?:quantity|qty)\b\s*(?::|=|is)?\s*([0-9][\d,]*(?:\.\d+)?)/gi;
const unitPriceLabelPattern =
  /\b(?:unit\s*(?:price|rate)|price\s+per\s+unit|rate\s+per\s+unit)\b\s*(?::|=|is)?\s*(INR|Rs\.?|rupees|₹|USD|US\$|EUR|€|GBP|£|JPY|¥|\$)?\s*([0-9][\d,]*(?:\.\d{1,2})?)/gi;
const lineAmountLabelPattern =
  /\b(?:line\s*(?:total|amount)|extended\s+(?:amount|price)|item\s+total)\b\s*(?::|=|is)?\s*(INR|Rs\.?|rupees|₹|USD|US\$|EUR|€|GBP|£|JPY|¥|\$)?\s*([0-9][\d,]*(?:\.\d{1,2})?)/gi;

function uniqueLabelledMatch(
  text: string,
  sourcePattern: RegExp,
): RegExpMatchArray | null {
  const pattern = new RegExp(sourcePattern.source, 'gi');
  const matches = [...text.matchAll(pattern)];
  return matches.length === 1 ? matches[0] : null;
}

function parseLineItemBlocks(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  const headerPattern = /^\s*(?:line\s*item|item)\s*(?:#|no\.?\s*)?\d+\s*[:.)-]?\s*/gim;
  const headers = [...normalized.matchAll(headerPattern)];
  if (headers.length > 0) {
    return headers.flatMap((header, index) => {
      const start = header.index ?? 0;
      const end = headers[index + 1]?.index ?? normalized.length;
      const block = normalized.slice(start, end).trim();
      return block ? [block] : [];
    });
  }

  const paragraphs = normalized.split(/\n\s*\n+/).map((item) => item.trim()).filter(Boolean);
  const hasQuantity = (value: string) => {
    quantityLabelPattern.lastIndex = 0;
    return quantityLabelPattern.test(value);
  };
  const hasUnitPrice = (value: string) => {
    unitPriceLabelPattern.lastIndex = 0;
    return unitPriceLabelPattern.test(value);
  };
  const completeParagraphs = paragraphs.filter((item) => hasQuantity(item) && hasUnitPrice(item));
  const itemLikeParagraphs = paragraphs.filter((item) => hasQuantity(item) || hasUnitPrice(item));
  if (completeParagraphs.length > 1 && completeParagraphs.length === itemLikeParagraphs.length) {
    return completeParagraphs;
  }

  quantityLabelPattern.lastIndex = 0;
  unitPriceLabelPattern.lastIndex = 0;
  const quantityMatches = [...normalized.matchAll(quantityLabelPattern)];
  const unitPriceMatches = [...normalized.matchAll(unitPriceLabelPattern)];
  return quantityMatches.length === 1 && unitPriceMatches.length === 1 ? [normalized] : [];
}

function parseInvoiceLineItem(block: string, index: number): ParsedInvoiceLineItem | null {
  const quantityMatch = uniqueLabelledMatch(block, quantityLabelPattern);
  const unitPriceMatch = uniqueLabelledMatch(block, unitPriceLabelPattern);
  if (!quantityMatch || !unitPriceMatch) return null;

  const quantity = Number(quantityMatch[1].replaceAll(',', ''));
  const unitPriceAmount = Number(unitPriceMatch[2].replaceAll(',', ''));
  if (!Number.isFinite(quantity) || quantity <= 0 ||
    !Number.isFinite(unitPriceAmount) || unitPriceAmount < 0) {
    return null;
  }

  const lineAmountMatch = uniqueLabelledMatch(block, lineAmountLabelPattern);
  const reportedAmount = lineAmountMatch
    ? {
        key: 'subtotal' as const,
        label: 'reported line amount',
        amount: Number(lineAmountMatch[2].replaceAll(',', '')),
        currency: normalizeCurrency(lineAmountMatch[1]),
      }
    : null;
  if (reportedAmount && (!Number.isFinite(reportedAmount.amount) || reportedAmount.amount < 0)) {
    return null;
  }

  const descriptionMatch =
    /(?:^|\n)\s*(?:description|service|product)\s*[:=]\s*([^\n|;]+)/i.exec(block);
  const headerDescriptionMatch =
    /^[ \t]*(?:line\s*item|item)[ \t]*(?:#|no\.?[ \t]*)?\d+[ \t]*[:.)-]?[ \t]*([^\n]+)/i.exec(block);
  const description = (descriptionMatch?.[1] ?? headerDescriptionMatch?.[1] ?? '').trim() || null;

  return {
    index,
    description,
    quantity,
    unitPrice: {
      key: 'subtotal',
      label: 'unit price',
      amount: unitPriceAmount,
      currency: normalizeCurrency(unitPriceMatch[1]),
    },
    reportedAmount,
  };
}

function analyzeInvoiceLineItems(
  text: string,
  reportedSubtotal: ParsedAmount | undefined,
): InvoiceLineItemAnalysis {
  const blocks = parseLineItemBlocks(text);
  const calculations: FinancialArithmeticCheck[] = [];
  const contextWarnings: string[] = [];
  if (blocks.length === 0) {
    quantityLabelPattern.lastIndex = 0;
    unitPriceLabelPattern.lastIndex = 0;
    const quantities = [...text.matchAll(quantityLabelPattern)];
    const rates = [...text.matchAll(unitPriceLabelPattern)];
    if (quantities.length > 1 || rates.length > 1) {
      contextWarnings.push(
        'Multiple quantity/unit-price pairs were detected without unambiguous line-item boundaries. No line items were cross-paired and no line-item subtotal was calculated.',
      );
    }
    return { calculations, contextWarnings };
  }

  const items: ParsedInvoiceLineItem[] = [];
  let incompleteItem = false;
  for (const [index, block] of blocks.entries()) {
    quantityLabelPattern.lastIndex = 0;
    unitPriceLabelPattern.lastIndex = 0;
    const hasQuantity = quantityLabelPattern.test(block);
    quantityLabelPattern.lastIndex = 0;
    const hasUnitPrice = unitPriceLabelPattern.test(block);
    unitPriceLabelPattern.lastIndex = 0;
    if (!hasQuantity && !hasUnitPrice) continue;

    const item = parseInvoiceLineItem(block, index + 1);
    if (!item) {
      incompleteItem = true;
      contextWarnings.push(
        'Line item ' + (index + 1) +
        ' was not recalculated because it does not contain one unambiguous positive quantity and source-stated unit price.',
      );
      continue;
    }
    items.push(item);
    const expectedAmount = roundMoney(item.quantity * item.unitPrice.amount);
    const description = item.description ? ' (' + item.description.slice(0, 100) + ')' : '';
    if (item.reportedAmount) {
      calculations.push(compareAmounts({
        id: 'line-item-' + item.index,
        label: 'Line item ' + item.index + description,
        formula: 'quantity (' + formatAmount(item.quantity) + ') × unit price',
        operands: [item.unitPrice],
        expectedAmount,
        reported: item.reportedAmount,
      }));
    } else {
      const currency = item.unitPrice.currency ? item.unitPrice.currency + ' ' : '';
      contextWarnings.push(
        'Line item ' + item.index + description + ': quantity ' + formatAmount(item.quantity) +
        ' × source-stated unit price ' + currency + formatAmount(item.unitPrice.amount) +
        ' = ' + currency + formatAmount(expectedAmount) +
        '. This is a derived amount; no separately reported line amount was available for comparison.',
      );
    }
  }

  if (items.length > 0 && reportedSubtotal && !incompleteItem) {
    const formula = items
      .map((item) =>
        'quantity (' + formatAmount(item.quantity) + ') × unit price (' +
        formatAmount(item.unitPrice.amount) + ')')
      .join(' + ');
    calculations.push(compareAmounts({
      id: 'line-items-subtotal',
      label: 'Invoice line-item subtotal',
      formula: 'sum of ' + formula,
      operands: items.map((item) => item.unitPrice),
      expectedAmount: items.reduce(
        (sum, item) => sum + item.quantity * item.unitPrice.amount,
        0,
      ),
      reported: reportedSubtotal,
    }));
  } else if (incompleteItem && reportedSubtotal) {
    contextWarnings.push(
      'The line-item subtotal was not reconciled because one or more detected line-item blocks were incomplete. Obtain each source-stated quantity and unit price before comparing the subtotal.',
    );
  }

  return { calculations, contextWarnings };
}

function extractTaxRate(text: string): number | null {
  const match = /\b(?:GST|VAT|tax)\s*(?:rate)?\s*(?::|is|of|@)?\s*(\d{1,3}(?:\.\d{1,2})?)\s*%/i.exec(text);
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isFinite(rate) && rate >= 0 && rate <= 100 ? rate : null;
}



function extractExplicitInvoiceTotal(text: string): ParsedAmount | undefined {
  const labelPattern = /\b(?:invoice\s+total|grand\s+total|total\s+amount)\b(?!\s+(?:paid|received|due|outstanding))/gi;
  const labels = [...text.matchAll(labelPattern)];
  if (labels.length !== 1) return undefined;
  const label = labels[0];
  const start = (label.index ?? 0) + label[0].length;
  const parsed = amountAfterLabel.exec(text.slice(start));
  if (!parsed) return undefined;
  const amount = Number(parsed[2].replaceAll(',', ''));
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  return {
    key: 'invoiceTotal',
    label: 'explicit invoice total',
    amount,
    currency: normalizeCurrency(parsed[1]),
  };
}

function hasExplicitMatchingCurrency(amounts: readonly ParsedAmount[]): boolean {
  if (amounts.length < 2 || amounts.some((amount) => amount.currency === null)) return false;
  const currencies = new Set(amounts.map((amount) => amount.currency));
  return currencies.size === 1 &&
    !currencies.has('USD_OR_OTHER') &&
    !currencies.has('JPY_OR_CNY');
}

function normalizePaymentStatus(value: string): PaymentStatusClaim | null {
  const normalized = value.toLowerCase().replace(/[-_]+/g, ' ').trim();
  if (/\b(?:partially paid|part paid|partial|part-payment)\b/.test(normalized)) return 'partially_paid';
  if (/\b(?:pending|awaiting payment)\b/.test(normalized)) return 'pending';
  if (/\b(?:unpaid|open|outstanding|not paid)\b/.test(normalized)) return 'unpaid';
  if (/\bapproved\b/.test(normalized)) return 'approved';
  if (/\b(?:paid|settled|payment received)\b/.test(normalized)) return 'paid';
  return null;
}

function analyzePaymentAssessment(
  text: string,
  amounts: {
    readonly amountPaid: ParsedAmount | undefined;
    readonly balanceDue: ParsedAmount | undefined;
    readonly invoiceTotal: ParsedAmount | undefined;
  },
  reconciliation: FinancialArithmeticCheck | undefined,
  currenciesAreComparable: boolean,
): DeterministicPaymentAssessment {
  const indicators: PaymentStatusIndicator[] = [];
  const warnings: string[] = [];
  const questions: string[] = [];
  const claims = new Set<PaymentStatusClaim>();
  const explicitStatusMatch =
    /\bpayment\s+status\b\s*[:=]?\s*(partially\s+paid|part[- ]paid|paid\s+in\s+full|fully\s+paid|settled|paid|pending|unpaid|open|outstanding|approved)\b/i.exec(text);
  if (explicitStatusMatch) {
    const status = normalizePaymentStatus(explicitStatusMatch[1]);
    if (status) claims.add(status);
  }

  const phraseRules: readonly { status: PaymentStatusClaim; pattern: RegExp }[] = [
    { status: 'partially_paid', pattern: /\b(?:partially paid|part[- ]paid|partial payment received)\b/i },
    { status: 'paid', pattern: /\b(?:paid in full|fully paid|settled(?: in full)?|payment received)\b/i },
    { status: 'unpaid', pattern: /\b(?:unpaid|not\s+(?:yet\s+)?paid|payment not received|no payment received)\b/i },
    { status: 'pending', pattern: /\b(?:payment pending|pending payment|awaiting payment)\b/i },
  ];
  for (const rule of phraseRules) {
    if (rule.pattern.test(text)) claims.add(rule.status);
  }

  const genericStatusMatch =
    /\b(?:invoice\s+)?status\s*[:=]\s*(pending|approved|paid|settled|partially\s+paid|part[- ]paid|unpaid|open|outstanding)\b/i.exec(text);
  let genericPendingIsAmbiguous = false;
  if (genericStatusMatch && !explicitStatusMatch) {
    const genericStatus = normalizePaymentStatus(genericStatusMatch[1]);
    if (genericStatus === 'pending') {
      genericPendingIsAmbiguous = true;
      indicators.push('generic_pending_status_ambiguous');
      warnings.push('The label "pending" is not enough to establish a payment state. It may refer to payment, approval, or invoice processing; do not treat it as proof of either paid or unpaid status.');
      questions.push('Does "pending" refer to payment, approval, or invoice processing? Confirm the source field meaning and provide the payment record or current balance before classifying settlement.');
    } else if (genericStatus) {
      claims.add(genericStatus);
    }
  }

  if (amounts.amountPaid) indicators.push('amount_paid_reported');
  if (amounts.balanceDue) indicators.push('balance_due_reported');

  const reportedStatus = claims.size === 1 ? [...claims][0] : null;
  if (claims.has('paid')) indicators.push('payment_status_paid_claimed');
  if (claims.has('partially_paid')) indicators.push('payment_status_partially_paid_claimed');
  if (claims.has('pending')) indicators.push('payment_status_pending_claimed');
  if (claims.has('unpaid')) indicators.push('payment_status_unpaid_claimed');
  if (claims.has('approved')) indicators.push('payment_approval_only');

  let conflictingClaims = claims.size > 1;
  if (claims.has('approved') && claims.size === 1) {
    warnings.push('Approval is not payment settlement. An approved invoice or payment request does not establish that funds were transferred or received.');
    questions.push('Is there a separate payment status, and what remittance, receipt, or bank record confirms that funds were actually transferred or received?');
  }
  if (claims.has('pending') && !genericPendingIsAmbiguous) {
    warnings.push('The source explicitly describes payment as pending. This indicates an unresolved payment state, not a completed settlement.');
    questions.push('What is the source-stated outstanding amount and expected payment date, and is there a remittance or receipt record?');
  }
  if (claims.has('paid')) {
    warnings.push('A "paid" label is a source claim, not independent proof that funds cleared. Verify the remittance advice, receipt, or bank record before treating the invoice as settled.');
    questions.push('What remittance advice, receipt, or bank record confirms that the reported payment cleared and was allocated to this invoice?');
  }
  if (claims.has('partially_paid')) {
    warnings.push('A partial-payment label does not establish the amount allocated to this invoice. Confirm both the amount received and the remaining balance against source payment records.');
    questions.push('What source-stated amount has been received, and what balance remains due on this invoice?');
  }
  if (claims.has('unpaid')) {
    warnings.push('An unpaid/open status is a source claim. Confirm that no payment, credit, advance, or offset has since been allocated to this invoice.');
    questions.push('Has any payment, credit, advance, or offset been allocated since this unpaid status was recorded?');
  }

  if (amounts.amountPaid && amounts.invoiceTotal) {
    if (!currenciesAreComparable) {
      warnings.push('Amount paid was not compared with the invoice total because both values do not carry the same explicit, unambiguous currency. No payment balance was inferred.');
      questions.push('Confirm the ISO currency for both the amount paid and invoice total before reconciling payment.');
    } else {
      const difference = roundMoney(amounts.invoiceTotal.amount - amounts.amountPaid.amount);
      if (difference < -0.01) {
        indicators.push('potential_overpayment');
        warnings.push('The reported amount paid exceeds the invoice total by ' +
          amounts.invoiceTotal.currency + ' ' + formatAmount(Math.abs(difference)) +
          '. Treat this as a potential overpayment or allocation issue, not a confirmed overpayment; it may include an advance, credit, or payment for another invoice.');
        questions.push('Does the excess payment belong to this invoice, another invoice, an advance, or a credit balance? Obtain the remittance allocation before recording an overpayment.');
      } else if (difference > 0.01 && !amounts.balanceDue) {
        warnings.push('The derived unpaid remainder is ' + amounts.invoiceTotal.currency + ' ' +
          formatAmount(difference) + ' (invoice total minus reported amount paid). This is a calculated value, not a source-stated balance due; confirm credits, adjustments, and payment allocation.');
        questions.push('Does the source independently state the remaining balance, and have all credits, adjustments, and payments been allocated to this invoice?');
      } else if (Math.abs(difference) <= 0.01) {
        warnings.push('The reported amount paid matches the invoice total arithmetically, but this does not independently prove that funds cleared or were allocated to this invoice.');
      }

      if (reportedStatus === 'paid' && difference > 0.01) conflictingClaims = true;
      if ((reportedStatus === 'unpaid' || reportedStatus === 'pending') && difference < -0.01) conflictingClaims = true;
      if (reportedStatus === 'partially_paid' &&
        (amounts.amountPaid.amount <= 0 || difference <= 0.01)) conflictingClaims = true;
    }
  }

  if (amounts.balanceDue && amounts.invoiceTotal && !currenciesAreComparable) {
    warnings.push('Balance due was not compared with the invoice total because the values do not carry the same explicit, unambiguous currency.');
    questions.push('Confirm the ISO currency for the balance due and invoice total before reconciling payment.');
  }
  if (amounts.amountPaid && amounts.balanceDue && amounts.invoiceTotal && currenciesAreComparable) {
    if (reconciliation?.status === 'consistent') {
      indicators.push('payment_amounts_reconciled');
      warnings.push('Amount paid plus balance due matches the invoice total. This verifies arithmetic consistency only; it does not prove payment receipt, clearance, or correct allocation.');
    } else if (reconciliation && reconciliation.status !== 'consistent') {
      conflictingClaims = true;
      warnings.push(reconciliation.message);
      questions.push('Which source-stated amount is incorrect: amount paid, balance due, or invoice total? Reconcile these values against the invoice and payment records.');
    }
  } else if ((amounts.amountPaid || amounts.balanceDue) && !amounts.invoiceTotal) {
    warnings.push('Payment amounts were reported without a source-stated invoice total. A complete payment reconciliation was not possible.');
    questions.push('Provide the source-stated invoice total and confirm which payments or credits have been allocated to this invoice.');
  }

  if (reportedStatus === 'paid' && amounts.balanceDue && amounts.balanceDue.amount > 0) {
    conflictingClaims = true;
  }
  if ((reportedStatus === 'unpaid' || reportedStatus === 'pending') &&
    amounts.balanceDue && amounts.balanceDue.amount === 0) {
    conflictingClaims = true;
  }
  if (reportedStatus === 'partially_paid' &&
    amounts.balanceDue && amounts.balanceDue.amount === 0) {
    conflictingClaims = true;
  }
  if (conflictingClaims) {
    indicators.push('payment_status_amount_conflict');
    warnings.push('The stated payment status conflicts with another status label or the reported payment amounts. Do not resolve the contradiction by guessing.');
    questions.push('Which payment status and amounts are authoritative for this invoice? Confirm them against the source invoice and payment records.');
  }

  const hasPaymentInformation = claims.size > 0 || Boolean(amounts.amountPaid || amounts.balanceDue);
  const status: DeterministicPaymentAssessment['status'] = genericPendingIsAmbiguous
    ? 'ambiguous'
    : conflictingClaims
      ? 'conflicting_claims'
      : indicators.includes('potential_overpayment')
        ? 'potential_overpayment'
        : reconciliation && reconciliation.status === 'mismatch'
          ? 'mismatch_detected'
          : amounts.amountPaid && amounts.balanceDue && amounts.invoiceTotal && reconciliation?.status === 'consistent'
            ? 'amounts_reconciled'
            : hasPaymentInformation
              ? 'reported_unverified'
              : 'not_indicated';

  return {
    status,
    reportedStatus,
    indicators: [...new Set(indicators)],
    warnings: [...new Set(warnings)],
    questions: [...new Set(questions)],
  };
}

function analyzeTaxTreatment(
  text: string,
  amounts: {
    readonly subtotal: ParsedAmount | undefined;
    readonly tax: ParsedAmount | undefined;
    readonly taxableAmount: ParsedAmount | undefined;
    readonly invoiceTotal: ParsedAmount | undefined;
  },
  taxRate: number | null,
): DeterministicTaxTreatment {
  const invoiceContext = Boolean(amounts.subtotal && amounts.invoiceTotal) ||
    (/\binvoice\b/i.test(text) && /\b(?:gst|vat|tax)\b/i.test(text));
  const taxInclusive = /\b(?:tax[- ]inclusive|inclusive of (?:gst|vat|tax)|(?:gst|vat|tax) included in (?:the )?(?:subtotal|total|price))\b/i.test(text);
  const taxExclusive = /\b(?:tax[- ]exclusive|exclusive of (?:gst|vat|tax)|(?:gst|vat|tax) is (?:extra|additional)|tax to be added)\b/i.test(text);
  const exemptionClaimed = /\b(?:gst|vat|tax)[- ]exempt(?:ion)?\b|\bexempt(?:ion)? from (?:gst|vat|tax)\b/i.test(text);
  const zeroRatedClaimed = /\bzero[- ]rated\b|\b(?:gst|vat|tax)\s+(?:rate\s*)?(?:is\s*)?0(?:\.0+)?\s*%/i.test(text) || taxRate === 0;
  const reverseChargeClaimed = /\b(?:reverse[- ]charge|rcm|recipient (?:is )?liable for (?:gst|vat|tax)|tax payable by (?:the )?recipient)\b/i.test(text);
  const noTaxClaimed = /\bno (?:gst|vat|tax)\b|\b(?:gst|vat|tax) (?:is )?(?:not applicable|not charged|not levied|nil|zero)\b/i.test(text);
  const explicitlyUnspecified = /\b(?:gst|vat|tax)(?:\s+(?:amount|rate|details|treatment|applicability))?\s*[:=,-]?\s*(?:(?:is|are|was|were)\s*)?(?:not (?:specified|stated|provided|shown|listed|available|mentioned)|unspecified|unknown|missing|blank)\b/i.test(text);
  const hasTaxAmount = Boolean(amounts.tax);
  const hasTaxRate = taxRate !== null;
  const hasTaxableBase = Boolean(amounts.taxableAmount);
  const explicitTaxDetail = hasTaxAmount || hasTaxRate || exemptionClaimed || zeroRatedClaimed || reverseChargeClaimed || noTaxClaimed || taxInclusive || taxExclusive;
  const taxDetailsMissing = explicitlyUnspecified || (invoiceContext && !explicitTaxDetail) ||
    Boolean(invoiceContext && (hasTaxAmount || hasTaxRate) && !(hasTaxAmount && hasTaxRate && hasTaxableBase));
  const treatmentClaims = [taxInclusive, taxExclusive, exemptionClaimed, zeroRatedClaimed, reverseChargeClaimed, noTaxClaimed].filter(Boolean).length;
  const positiveTaxEvidence = Boolean(amounts.tax && amounts.tax.amount > 0) ||
    (taxRate !== null && taxRate > 0);
  const conflicts = (taxInclusive && taxExclusive) ||
    (exemptionClaimed && zeroRatedClaimed) ||
    ((exemptionClaimed || zeroRatedClaimed || noTaxClaimed) && positiveTaxEvidence);

  const indicators: TaxTreatmentIndicator[] = [];
  if (hasTaxAmount) indicators.push('tax_amount_reported');
  if (hasTaxRate) indicators.push('tax_rate_reported');
  if (hasTaxableBase) indicators.push('taxable_base_reported');
  if (taxDetailsMissing) indicators.push('tax_details_missing');
  if (taxInclusive) indicators.push('tax_inclusive_claimed');
  if (taxExclusive) indicators.push('tax_exclusive_claimed');
  if (exemptionClaimed) indicators.push('tax_exemption_claimed');
  if (zeroRatedClaimed) indicators.push('zero_rated_claimed');
  if (reverseChargeClaimed) indicators.push('reverse_charge_claimed');
  if (noTaxClaimed) indicators.push('no_tax_claimed');
  if (conflicts) indicators.push('conflicting_tax_treatment_claims');

  const warnings: string[] = [];
  const questions: string[] = [];
  if (taxDetailsMissing) {
    warnings.push('GST/tax treatment is not fully established. A subtotal matching the invoice total does not prove that tax is zero or not applicable; do not infer tax treatment from matching totals.');
    questions.push('What GST/tax treatment applies, and what invoice, purchase-order, contract, or other source establishes the applicable rate, amount, or reason no tax applies?');
  }
  if (taxInclusive) {
    warnings.push('The text describes the amount as tax-inclusive. Do not add tax to the stated total a second time; verify the source-stated taxable base and tax breakout before checking the split.');
    questions.push('Does the source explicitly identify the taxable base and GST/tax amount included in the stated total? Provide the source breakdown; do not add tax twice.');
  }
  if (taxExclusive && (!hasTaxAmount || !hasTaxRate || !hasTaxableBase)) {
    warnings.push('The text describes tax as additional, but the source does not provide all inputs needed for a tax check. Do not calculate tax without an explicit taxable base and applicable rate.');
    questions.push('What explicit taxable base, applicable GST/tax rate, and tax amount does the source provide for the tax-exclusive invoice?');
  }
  if (exemptionClaimed) {
    warnings.push('A tax-exemption treatment is claimed but is not independently established by that wording. Verify the applicable source basis or exemption documentation before accepting it.');
    questions.push('What source or supporting exemption documentation establishes the claimed GST/tax exemption?');
  }
  if (zeroRatedClaimed) {
    warnings.push('A zero-rated tax treatment is claimed. Do not treat it as established merely from a zero rate or amount; verify the source basis and required supporting records.');
    questions.push('What source establishes the claimed zero-rated treatment, and what supporting records apply to this invoice?');
  }
  if (reverseChargeClaimed) {
    warnings.push('A reverse-charge treatment is indicated. Do not infer that supplier-side tax is simply zero; verify who is liable and the applicable source-stated base, rate, and amount.');
    questions.push('What source establishes the reverse-charge arrangement, who is responsible for the tax, and what taxable base/rate/amount applies?');
  }
  if (noTaxClaimed) {
    warnings.push('The text claims that no GST/tax applies. Treat that as an unverified tax-treatment claim, not proof that tax is zero or not applicable.');
    questions.push('What invoice or supporting source establishes that no GST/tax is applicable to this transaction?');
  }
  if ((hasTaxAmount || hasTaxRate) && !(hasTaxAmount && hasTaxRate && hasTaxableBase)) {
    warnings.push('Tax arithmetic was not performed because an explicit taxable base, applicable rate, and reported tax amount are not all available. A subtotal is not silently substituted for the taxable base.');
    questions.push('Provide the source-stated taxable base, applicable GST/tax rate, and reported tax amount before requesting a recalculation.');
  }
  if (conflicts) {
    warnings.push('The supplied text contains conflicting tax-treatment claims or amounts. Resolve the source contradiction before interpreting the tax treatment or calculating a total.');
    questions.push('Which tax treatment is actually stated in the governing invoice or supporting document, and which conflicting statement should be corrected?');
  }

  const uniqueQuestions = [...new Set(questions)];
  const status: DeterministicTaxTreatment['status'] = conflicts
    ? 'conflicting_claims'
    : uniqueQuestions.length > 0
      ? (treatmentClaims > 0 ? 'special_treatment_claimed' : 'details_incomplete')
      : hasTaxAmount && hasTaxRate && hasTaxableBase
        ? 'details_reported'
        : 'not_indicated';
  return { status, indicators, warnings, questions: uniqueQuestions };
}

function extractAmounts(text: string): Map<AmountKey, ParsedAmount> {
  const amounts = new Map<AmountKey, ParsedAmount>();
  for (const item of amountPatterns) {
    const pattern = new RegExp(item.pattern.source, item.pattern.flags);
    for (const match of text.matchAll(pattern)) {
      const index = match.index ?? 0;
      const parsed = amountAfterLabel.exec(text.slice(index + match[0].length));
      if (!parsed) continue;
      const amount = Number(parsed[2].replaceAll(',', ''));
      if (!Number.isFinite(amount)) continue;
      const currency = normalizeCurrency(parsed[1]);
      const current = amounts.get(item.key);
      if (!current || item.label.startsWith('reported ')) {
        amounts.set(item.key, { key: item.key, label: item.label, amount, currency });
      }
      break;
    }
  }
  return amounts;
}

function compareAmounts(input: {
  readonly id: string;
  readonly label: string;
  readonly formula: string;
  readonly operands: readonly ParsedAmount[];
  readonly expectedAmount: number;
  readonly reported: ParsedAmount;
}): FinancialArithmeticCheck {
  const explicitCurrencies = new Set(
    [...input.operands, input.reported]
      .map((operand) => operand.currency)
      .filter((currency): currency is string => currency !== null),
  );
  const allAmountsHaveCurrency = [...input.operands, input.reported].every((operand) => operand.currency !== null);
  const currency = explicitCurrencies.size === 1 && allAmountsHaveCurrency ? [...explicitCurrencies][0] : null;
  const operands: FinancialArithmeticOperand[] = [
    ...input.operands,
    input.reported,
  ].map((operand) => ({
    label: operand.label,
    amount: operand.amount,
    currency: operand.currency,
  }));

  const ambiguousCurrency = [...explicitCurrencies].some((value) =>
    value === 'USD_OR_OTHER' || value === 'JPY_OR_CNY');
  const mixedMissingCurrency = explicitCurrencies.size > 0 && !allAmountsHaveCurrency;
  if (explicitCurrencies.size > 1 || ambiguousCurrency || mixedMissingCurrency) {
    const reason = ambiguousCurrency
      ? 'one or more currency symbols are ambiguous'
      : mixedMissingCurrency
        ? 'one or more operands have no explicit currency'
        : `the operands use different currencies (${[...explicitCurrencies].join(', ')})`;
    return {
      id: input.id,
      label: input.label,
      formula: input.formula,
      status: 'currency_mismatch',
      operands,
      expectedAmount: null,
      reportedAmount: input.reported.amount,
      difference: null,
      currency: null,
      message: `${input.label} was not recalculated because ${reason}. Specify matching ISO currency codes and, where needed, an explicit conversion rate and date.`,
    };
  }

  const expectedAmount = roundMoney(input.expectedAmount);
  const reportedAmount = roundMoney(input.reported.amount);
  const difference = roundMoney(reportedAmount - expectedAmount);
  const status = Math.abs(difference) <= 0.01 ? 'consistent' : 'mismatch';
  const currencyPrefix = currency ? `${currency} ` : '';
  const currencyWarning = allAmountsHaveCurrency ? '' : ' Currency was not explicitly stated on every amount; confirm units match.';
  const formula = input.operands
    .map((operand) => `${operand.label}: ${currencyPrefix}${formatAmount(operand.amount)}`)
    .join('; ');
  const message = status === 'consistent'
    ? `${input.label} is arithmetically consistent. Formula: ${input.formula}. Inputs: ${formula}. Expected and reported amount: ${currencyPrefix}${formatAmount(reportedAmount)}.${currencyWarning}`
    : `${input.label} mismatch. Formula: ${input.formula}. Inputs: ${formula}. Correct amount: ${currencyPrefix}${formatAmount(expectedAmount)}; reported amount: ${currencyPrefix}${formatAmount(reportedAmount)} (${currencyPrefix}${formatAmount(Math.abs(difference))} ${difference > 0 ? 'overstated' : 'understated'}).${currencyWarning}`;

  return {
    id: input.id,
    label: input.label,
    formula: input.formula,
    status,
    operands,
    expectedAmount,
    reportedAmount,
    difference,
    currency,
    message,
  };
}

function normalizeCurrency(value: string | undefined): string | null {
  if (!value) return null;
  const normalized = value.toUpperCase().replaceAll('.', '');
  if (normalized === '₹' || normalized === 'RS' || normalized === 'RUPEES') return 'INR';
  if (normalized === 'US$' || normalized === 'USD') return 'USD';
  if (normalized === '$') return 'USD_OR_OTHER';
  if (normalized === '€' || normalized === 'EUR') return 'EUR';
  if (normalized === '£' || normalized === 'GBP') return 'GBP';
  if (normalized === '¥' || normalized === 'JPY') return 'JPY_OR_CNY';
  return normalized;
}

function extractReportingPeriods(text: string): string[] {
  const periods = new Set<string>();
  const monthNames: Readonly<Record<string, string>> = {
    jan: 'January', january: 'January',
    feb: 'February', february: 'February',
    mar: 'March', march: 'March',
    apr: 'April', april: 'April',
    may: 'May',
    jun: 'June', june: 'June',
    jul: 'July', july: 'July',
    aug: 'August', august: 'August',
    sep: 'September', sept: 'September', september: 'September',
    oct: 'October', october: 'October',
    nov: 'November', november: 'November',
    dec: 'December', december: 'December',
  };

  const monthYear = /\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?\s+(20\d{2})\b/gi;
  for (const match of text.matchAll(monthYear)) {
    const month = monthNames[match[1].toLowerCase()];
    if (month) periods.add(month + ' ' + match[2]);
  }

  const reverseMonthYear = /\b(20\d{2})\s+(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\b/gi;
  for (const match of text.matchAll(reverseMonthYear)) {
    const month = monthNames[match[2].toLowerCase()];
    if (month) periods.add(month + ' ' + match[1]);
  }

  const quarters = /\b(Q[1-4])\s*(20\d{2})\b/gi;
  for (const match of text.matchAll(quarters)) {
    periods.add(match[1].toUpperCase() + ' ' + match[2]);
  }

  const fiscalYears = /\bFY\s*(20\d{2})(?:[-/](\d{2,4}))?\b/gi;
  for (const match of text.matchAll(fiscalYears)) {
    periods.add('FY ' + match[1] + (match[2] ? '-' + match[2] : ''));
  }

  return [...periods];
}

function analyzeReportingPeriodCoverage(
  text: string,
  reportingPeriods: readonly string[],
): FinancialReportingPeriodCoverage[] {
  const byPeriod = new Map<string, {
    hasGrossProfit: boolean;
    hasNetSales: boolean;
    hasCostOfGoodsSold: boolean;
  }>();
  const segments = text.split(/(?<=[.!?])\s+(?=[A-Z])|\r?\n+/);
  for (const segment of segments) {
    const segmentPeriods = extractReportingPeriods(segment);
    if (segmentPeriods.length !== 1) continue;
    const hasGrossProfit = /\bgross\s+profit\b/i.test(segment);
    const hasNetSales = /\bnet\s+sales\b/i.test(segment);
    const hasCostOfGoodsSold = /\b(?:cost\s+of\s+goods\s+sold|COGS)\b/i.test(segment);
    if (!hasGrossProfit && !hasNetSales && !hasCostOfGoodsSold) continue;

    const period = segmentPeriods[0];
    const current = byPeriod.get(period) ?? {
      hasGrossProfit: false,
      hasNetSales: false,
      hasCostOfGoodsSold: false,
    };
    current.hasGrossProfit ||= hasGrossProfit;
    current.hasNetSales ||= hasNetSales;
    current.hasCostOfGoodsSold ||= hasCostOfGoodsSold;
    byPeriod.set(period, current);
  }

  return reportingPeriods.flatMap((period) => {
    const coverage = byPeriod.get(period);
    if (!coverage) return [];
    const missingGrossProfitInputs = coverage.hasGrossProfit
      ? [
          ...(!coverage.hasNetSales ? ['net sales'] : []),
          ...(!coverage.hasCostOfGoodsSold ? ['cost of goods sold'] : []),
        ]
      : [];
    return [{
      period,
      ...coverage,
      missingGrossProfitInputs,
    }];
  });
}

function hasReportingPeriod(text: string): boolean {
  return /\b(?:FY\s*20\d{2}(?:[-/]\d{2,4})?|Q[1-4]\s*20\d{2}|(?:financial\s+)?(?:year|quarter|month)\s+ended|(?:for|during)\s+(?:the\s+)?(?:financial\s+)?(?:year|quarter|month)\s+(?:of\s+)?20\d{2}|20\d{2}[-/]\d{1,2}(?:[-/]\d{1,2})?)\b/i.test(text);
}
function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function formatAmount(value: number): string {
  return value.toLocaleString('en-IN', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2,
  });
}
