// Subway line bullets (colored circles; diamonds for express variants like 6X).
import subwayColors from "../../pages/api/subway-colors.json";

const COLORS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(subwayColors.lines).map(([k, v]) => [k, v.hex_color])),
  SI: "#08179C", // Staten Island Railway
};
const DARK_TEXT = new Set(["N", "Q", "R", "W"]);

/** How to draw a route id from the feeds ("6X", "GS", "SS", ...). */
export function lineStyle(routeId: string) {
  let label = routeId;
  let express = false;
  if (/^[0-9A-Z]X$/.test(routeId)) {
    label = routeId[0];
    express = true;
  } else if (routeId === "GS" || routeId === "FS" || routeId === "H") label = "S";
  else if (routeId === "SS" || routeId === "SIR") label = "SI";
  return {
    label,
    express,
    background: COLORS[label] || "#808183",
    color: DARK_TEXT.has(label) ? "#000000" : "#FFFFFF",
  };
}

/** Line letters to ask service alerts about for a route id ("6X" -> ["6X", "6"]). */
export function alertLines(routeId: string): string[] {
  const { label } = lineStyle(routeId);
  return label === routeId ? [routeId] : [routeId, label];
}

type BulletProps = { line: string; size?: string; fontSize?: string; className?: string };

/** A line bullet. `size` and `fontSize` take any CSS length (e.g. "2rem", "5vh"). */
export function Bullet({ line, size = "2rem", fontSize, className = "" }: BulletProps) {
  const s = lineStyle(line);
  return (
    <span
      className={`inline-flex items-center justify-center font-bold flex-shrink-0 leading-none ${className}`}
      style={{
        width: size,
        height: size,
        fontSize: fontSize || `calc(${size} * 0.55)`,
        background: s.background,
        color: s.color,
        borderRadius: s.express ? 0 : "9999px",
        clipPath: s.express ? "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)" : undefined,
      }}
      aria-label={`${s.label}${s.express ? " express" : ""} train`}
    >
      {s.label}
    </span>
  );
}

type BusBadgeProps = { route: string; height?: string; fontSize?: string };

/** A bus route label ("Q47", "M15-SBS") in a rounded box. Select Bus Service is blue, like its signs. */
export function BusBadge({ route, height = "2rem", fontSize }: BusBadgeProps) {
  const sbs = /-SBS$/.test(route);
  const label = route.replace(/-SBS$/, "");
  return (
    <span
      className="inline-flex flex-col items-center justify-center font-bold flex-shrink-0 leading-none rounded-md px-1"
      style={{
        height,
        minWidth: height,
        fontSize: fontSize || `calc(${height} * ${label.length > 3 ? 0.42 : 0.5})`,
        background: sbs ? "#0078C6" : "#F2A900",
        color: sbs ? "#FFFFFF" : "#000000",
      }}
      aria-label={`${label}${sbs ? " Select Bus Service" : ""} bus`}
    >
      {label}
      {sbs && <span style={{ fontSize: "0.5em", marginTop: "0.15em" }}>SBS</span>}
    </span>
  );
}
