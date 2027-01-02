// A pool's mean weekly use: the last seven days as read, and the days ahead at
// the last day's pace. Loaded on demand, because it brings ECharts with it.
import type { Runway } from "@codecast/shared/contracts/accountRunway";
import { useLocale, useT } from "../../hooks/useI18n";
import { OpsChart } from "../ops/chart/OpsChart";
import { axisBase, esc, swatch, tipRow, tooltipBase } from "../ops/chart/chartTheme";

const DAY_MS = 86_400_000;
type Point = { at: number; used: number };

export default function AccountPoolChart({ past, runway, now }: { past: Point[]; runway: Runway; now: number }) {
  const t = useT();
  const locale = useLocale();
  const ahead = runway.line;
  const day = (at: number) => new Date(at).toLocaleDateString(locale, { weekday: "short", day: "numeric" });
  const moment = (at: number) => new Date(at).toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" });
  const percent = (v: number) => `${Math.round(v)}%`;
  const dry = runway.state === "short" ? runway.dry_at : undefined;
  const words = { used: t("Used"), expected: t("At this pace"), now: t("Now"), dry: t("Runs out") };

  return (
    <>
      <div className="px-2 text-meta text-sol-text-dim">{t("Week used, average of the accounts")}</div>
      <OpsChart
        height={168}
        ariaLabel={t("Week used, average of the accounts")}
        deps={[past, runway, now, locale]}
        option={(c) => ({
          animation: false,
          grid: { left: 38, right: 14, top: 24, bottom: 22 },
          xAxis: {
            type: "time", min: past[0]?.at ?? now, max: ahead.at(-1)?.at ?? now, ...axisBase(c), splitLine: { show: false },
            minInterval: DAY_MS, axisLabel: { ...axisBase(c).axisLabel, hideOverlap: true, formatter: (v: number) => day(v) },
          },
          yAxis: { type: "value", min: 0, max: 100, interval: 50, ...axisBase(c), axisLabel: { ...axisBase(c).axisLabel, formatter: percent } },
          tooltip: {
            ...tooltipBase(c), trigger: "axis", axisPointer: { type: "line", lineStyle: { color: c.dim, width: 1 } },
            formatter: ((ps: { axisValue: number; seriesId: string; value: [number, number] }[]) => {
              // The two lines meet at now, where the reading is the one to name.
              const p = ps.find((x) => x.seriesId === "past") ?? ps[0];
              if (!p) return "";
              const read = p.seriesId === "past";
              return `<div style="color:${c.dim};font-size:11px">${esc(moment(p.value[0]))}</div>${tipRow(c, swatch(c.cyan, !read), read ? words.used : words.expected, percent(p.value[1]))}`;
            }) as never,
          },
          series: [
            {
              id: "past", type: "line", symbol: "none", data: past.map((p) => [p.at, p.used]),
              lineStyle: { color: c.cyan, width: 2 }, itemStyle: { color: c.cyan }, emphasis: { disabled: true },
              markLine: {
                silent: true, symbol: "none", animation: false,
                data: [
                  { xAxis: now, lineStyle: { color: c.dim, width: 1, type: "solid" }, label: { formatter: words.now, color: c.muted, fontFamily: c.ui, fontSize: 11, position: "end", align: dry ? "right" : "center" } },
                  ...(dry ? [{ xAxis: dry, lineStyle: { color: c.red, width: 1.5, type: "dashed" as const }, label: { formatter: words.dry, color: c.text, fontFamily: c.ui, fontSize: 11, position: "end" as const, align: "left" as const, offset: [4, 0] } }] : []),
                ],
              },
            },
            { id: "ahead", type: "line", symbol: "none", data: ahead.map((p) => [p.at, p.used]), lineStyle: { color: c.cyan, width: 2, type: [5, 4] }, itemStyle: { color: c.cyan }, emphasis: { disabled: true } },
          ],
        })}
      />
      <div className="sr-only"><table>
        <caption>{t("Week used, average of the accounts")}</caption>
        <thead><tr><th>{t("Day")}</th><th>{t("Used")}</th></tr></thead>
        <tbody>
          {[...past.filter((_, i) => i % 24 === 0), ...ahead.filter((_, i) => i > 0 && i % 24 === 0)].map((p) => (
            <tr key={p.at}><td>{day(p.at)}</td><td>{percent(p.used)}{p.at > now ? ` (${words.expected})` : ""}</td></tr>
          ))}
        </tbody>
      </table></div>
    </>
  );
}
