import { EmChargesStatus, PlotSizeMode } from '@prisma/client';

export interface PlotSizeValues {
  areaSqft: number;
  widthFt: number | null;
  lengthFt: number | null;
}

/** Every rate-list field of a project after a create/update is applied, in plain numbers. */
export interface ProjectPricingValues {
  basicRateMin: number | null;
  basicRateMax: number | null;
  emChargesStatus: EmChargesStatus | null;
  emCharges: number | null;
  emChargesNote: string | null;
  plcMinPercent: number | null;
  plcMaxPercent: number | null;
  plcNa: boolean;
  guidelineRate: number | null;
  guidelineRateApprox: boolean;
  guidelineRateNa: boolean;
  plotSizeMode: PlotSizeMode;
  plotSizes: PlotSizeValues[];
  plotAreaMin: number | null;
  plotAreaMax: number | null;
  budgetMin: number | null;
  budgetMax: number | null;
  budgetIsManual: boolean;
}

/** A range given with only one bound is a single value: min = max. */
function fillRange(min: number | null, max: number | null): [number | null, number | null] {
  return [min ?? max, max ?? min];
}

/**
 * Brings the values into their canonical shape: single values become
 * min = max ranges, "NA" clears the matching amounts, and the fields of the
 * plot-size mode that isn't selected are cleared. Doesn't validate.
 */
export function normalizePricing(values: ProjectPricingValues): ProjectPricingValues {
  const v = { ...values };

  [v.basicRateMin, v.basicRateMax] = fillRange(v.basicRateMin, v.basicRateMax);

  if (v.emChargesStatus === null) {
    if (v.emCharges !== null) v.emChargesStatus = EmChargesStatus.AMOUNT;
    else if (v.emChargesNote) v.emChargesStatus = EmChargesStatus.OTHERS;
  }
  if (v.emChargesStatus !== EmChargesStatus.AMOUNT) v.emCharges = null;
  if (v.emChargesStatus !== EmChargesStatus.OTHERS) v.emChargesNote = null;

  if (v.plcNa) {
    v.plcMinPercent = null;
    v.plcMaxPercent = null;
  } else {
    [v.plcMinPercent, v.plcMaxPercent] = fillRange(v.plcMinPercent, v.plcMaxPercent);
  }

  if (v.guidelineRateNa) {
    v.guidelineRate = null;
    v.guidelineRateApprox = false;
  }

  if (v.plotSizeMode === PlotSizeMode.RANGE) {
    v.plotSizes = [];
    [v.plotAreaMin, v.plotAreaMax] = fillRange(v.plotAreaMin, v.plotAreaMax);
  } else {
    v.plotAreaMin = null;
    v.plotAreaMax = null;
  }

  if (v.budgetIsManual) {
    [v.budgetMin, v.budgetMax] = fillRange(roundRupees(v.budgetMin), roundRupees(v.budgetMax));
  }

  return v;
}

function roundRupees(value: number | null) {
  return value === null ? null : Math.round(value);
}

/**
 * Budget range in whole rupees: the lowest basic rate × the smallest plot
 * area up to the highest basic rate × the largest plot area. Null when
 * there is no basic rate or no plot area to multiply it by.
 */
export function computeBudgetRange(
  values: Pick<
    ProjectPricingValues,
    'basicRateMin' | 'basicRateMax' | 'plotSizeMode' | 'plotSizes' | 'plotAreaMin' | 'plotAreaMax'
  >,
): { min: number; max: number } | null {
  const [rateMin, rateMax] = fillRange(values.basicRateMin, values.basicRateMax);
  if (rateMin === null || rateMax === null) return null;

  const areas =
    values.plotSizeMode === PlotSizeMode.RANGE
      ? [values.plotAreaMin, values.plotAreaMax].filter((a): a is number => a !== null)
      : values.plotSizes.map((s) => s.areaSqft);
  const positiveAreas = areas.filter((a) => a > 0);
  if (positiveAreas.length === 0) return null;

  return {
    min: Math.round(rateMin * Math.min(...positiveAreas)),
    max: Math.round(rateMax * Math.max(...positiveAreas)),
  };
}

/**
 * Cross-field rules the DTO decorators can't express. Expects normalized
 * values. `requirePlotSizes` is off for updates that don't touch plot sizes,
 * so projects created before plot sizes existed can still be edited.
 */
export function findPricingErrors(
  v: ProjectPricingValues,
  { requirePlotSizes }: { requirePlotSizes: boolean },
): string[] {
  const errors: string[] = [];
  const checkRange = (label: string, min: number | null, max: number | null) => {
    if (min !== null && max !== null && min > max) {
      errors.push(`${label}: minimum (${min}) must not be greater than maximum (${max})`);
    }
  };

  checkRange('Basic rate', v.basicRateMin, v.basicRateMax);
  checkRange('PLC %', v.plcMinPercent, v.plcMaxPercent);
  checkRange('Plot size range', v.plotAreaMin, v.plotAreaMax);
  checkRange('Budget', v.budgetMin, v.budgetMax);

  if (v.emChargesStatus === EmChargesStatus.AMOUNT && v.emCharges === null) {
    errors.push('E+M charges: enter an amount, or choose NA / Others');
  }
  if (v.emChargesStatus === EmChargesStatus.OTHERS && !v.emChargesNote) {
    errors.push('E+M charges: add a note when the status is Others');
  }

  if (requirePlotSizes) {
    if (v.plotSizeMode === PlotSizeMode.LIST && v.plotSizes.length === 0) {
      errors.push('Plot sizes: add at least one plot size');
    }
    if (v.plotSizeMode === PlotSizeMode.RANGE && v.plotAreaMin === null) {
      errors.push('Plot sizes: enter the minimum and maximum area of the size range');
    }
  }

  if (v.budgetIsManual && v.budgetMin === null) {
    errors.push('Budget: enter the budget, or turn off manual override to calculate it');
  }
  if (v.budgetIsManual && v.budgetMin !== null && v.budgetMin <= 0) {
    errors.push('Budget: must be a positive amount');
  }

  return errors;
}

/** Normalizes, fills in the calculated budget unless it's manual, and validates. */
export function resolvePricing(
  values: ProjectPricingValues,
  options: { requirePlotSizes: boolean },
): { values: ProjectPricingValues; errors: string[] } {
  const normalized = normalizePricing(values);
  if (!normalized.budgetIsManual) {
    const budget = computeBudgetRange(normalized);
    normalized.budgetMin = budget?.min ?? null;
    normalized.budgetMax = budget?.max ?? null;
  }
  return { values: normalized, errors: findPricingErrors(normalized, options) };
}
