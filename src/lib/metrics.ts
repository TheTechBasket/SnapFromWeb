/**
 * Minimal in-process Prometheus registry.
 *
 * Deliberately dependency-free: the metrics this service needs are a handful of
 * counters and one histogram. Everything is per-process, so with several
 * replicas each one exposes its own series and the scraper aggregates.
 */

type Labels = Record<string, string>;

function labelKey(labels: Labels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return '';
  return `{${keys.map((key) => `${key}="${escapeLabelValue(labels[key])}"`).join(',')}}`;
}

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

interface MetricMeta {
  name: string;
  help: string;
  type: 'counter' | 'gauge' | 'histogram';
}

const meta = new Map<string, MetricMeta>();
const counters = new Map<string, Map<string, number>>();
const gauges = new Map<string, Map<string, number>>();
const histograms = new Map<
  string,
  Map<string, { buckets: number[]; counts: number[]; sum: number; count: number }>
>();

/** Upper bounds in seconds; the last bucket is +Inf. */
export const CAPTURE_DURATION_BUCKETS = [0.25, 0.5, 1, 2, 5, 10, 20, 30, 60];

function declare(metric: MetricMeta): void {
  meta.set(metric.name, metric);
}

export function incrementCounter(
  name: string,
  help: string,
  labels: Labels = {},
  amount = 1,
): void {
  declare({ name, help, type: 'counter' });
  const series = counters.get(name) ?? new Map<string, number>();
  const key = labelKey(labels);
  series.set(key, (series.get(key) ?? 0) + amount);
  counters.set(name, series);
}

export function setGauge(name: string, help: string, value: number, labels: Labels = {}): void {
  declare({ name, help, type: 'gauge' });
  const series = gauges.get(name) ?? new Map<string, number>();
  series.set(labelKey(labels), value);
  gauges.set(name, series);
}

export function incrementGauge(name: string, help: string, labels: Labels = {}): void {
  declare({ name, help, type: 'gauge' });
  const series = gauges.get(name) ?? new Map<string, number>();
  const key = labelKey(labels);
  series.set(key, (series.get(key) ?? 0) + 1);
  gauges.set(name, series);
}

export function decrementGauge(name: string, help: string, labels: Labels = {}): void {
  declare({ name, help, type: 'gauge' });
  const series = gauges.get(name) ?? new Map<string, number>();
  const key = labelKey(labels);
  series.set(key, Math.max(0, (series.get(key) ?? 0) - 1));
  gauges.set(name, series);
}

export function observeHistogram(
  name: string,
  help: string,
  value: number,
  labels: Labels = {},
  buckets: number[] = CAPTURE_DURATION_BUCKETS,
): void {
  declare({ name, help, type: 'histogram' });
  const series =
    histograms.get(name) ??
    new Map<string, { buckets: number[]; counts: number[]; sum: number; count: number }>();
  const key = labelKey(labels);
  const existing = series.get(key) ?? {
    buckets,
    counts: new Array(buckets.length + 1).fill(0),
    sum: 0,
    count: 0,
  };

  let index = buckets.findIndex((bound) => value <= bound);
  if (index === -1) index = buckets.length;
  existing.counts[index] += 1;
  existing.sum += value;
  existing.count += 1;

  series.set(key, existing);
  histograms.set(name, series);
}

function renderCounters(lines: string[]): void {
  for (const [name, series] of counters) {
    lines.push(`# HELP ${name} ${meta.get(name)?.help ?? ''}`, `# TYPE ${name} counter`);
    for (const [labels, value] of series) lines.push(`${name}${labels} ${value}`);
  }
}

function renderGauges(lines: string[]): void {
  for (const [name, series] of gauges) {
    lines.push(`# HELP ${name} ${meta.get(name)?.help ?? ''}`, `# TYPE ${name} gauge`);
    for (const [labels, value] of series) lines.push(`${name}${labels} ${value}`);
  }
}

function renderHistograms(lines: string[]): void {
  for (const [name, series] of histograms) {
    lines.push(`# HELP ${name} ${meta.get(name)?.help ?? ''}`, `# TYPE ${name} histogram`);
    for (const [labels, entry] of series) {
      const prefix = labels ? labels.slice(0, -1) : '';
      const separator = prefix ? ',' : '{';
      const suffix = '}';
      // Prometheus buckets are cumulative: le="x" counts every observation <= x.
      let cumulative = 0;
      let total = 0;
      for (let i = 0; i < entry.buckets.length; i++) {
        cumulative += entry.counts[i];
        total += entry.counts[i];
        lines.push(
          `${name}_bucket${prefix}${separator}le="${entry.buckets[i]}"${suffix} ${cumulative}`,
        );
      }
      total += entry.counts[entry.buckets.length];
      lines.push(`${name}_bucket${prefix}${separator}le="+Inf"${suffix} ${total}`);
      lines.push(`${name}_sum${labels} ${entry.sum}`);
      lines.push(`${name}_count${labels} ${total}`);
    }
  }
}

/** Prometheus text exposition format (version 0.0.4). */
export function renderMetrics(): string {
  const lines: string[] = [];
  renderCounters(lines);
  renderGauges(lines);
  renderHistograms(lines);
  return `${lines.join('\n')}\n`;
}

/** Only useful in tests. */
export function resetMetrics(): void {
  meta.clear();
  counters.clear();
  gauges.clear();
  histograms.clear();
}
