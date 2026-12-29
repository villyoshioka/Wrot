import { blendColor, hexRgba, oklabLightness, oklabToHex } from "./color";
import { ZONE_PLACES } from "./zonePlaces";

/** A point on the ground, in degrees; north and east are positive. */
export interface Place {
  lat: number;
  lon: number;
}

const RAD = Math.PI / 180;

/** The sun's height above the horizon in degrees at `ms` (epoch), without refraction. */
export function sunAltitude(ms: number, { lat, lon }: Place): number {
  // Days since J2000, then the low-precision solar coordinates of the Astronomical Almanac.
  const d = ms / 864e5 - 10957.5;
  const anomaly = (357.529 + 0.98560028 * d) * RAD;
  const longitude = (280.459 + 0.98564736 * d + 1.915 * Math.sin(anomaly) + 0.02 * Math.sin(2 * anomaly)) * RAD;
  const tilt = 23.439 * RAD;
  const declination = Math.asin(Math.sin(tilt) * Math.sin(longitude));
  const ascension = Math.atan2(Math.cos(tilt) * Math.sin(longitude), Math.cos(longitude));
  const hourAngle = ((18.697375 + 24.065709824279 * d) * 15 + lon) * RAD - ascension;
  return (
    Math.asin(
      Math.sin(lat * RAD) * Math.sin(declination) +
        Math.cos(lat * RAD) * Math.cos(declination) * Math.cos(hourAngle)
    ) / RAD
  );
}

// Where the upper edge of the sun touches the horizon, refraction included.
const HORIZON = -0.833;

/** Sunrise and sunset (epoch ms, to the minute) in the 24 hours from `dayStart`; null where either is missing. */
export function sunTimes(dayStart: number, place: Place): { rise: number; set: number } | null {
  let rise: number | null = null;
  let set: number | null = null;
  let wasUp = sunAltitude(dayStart, place) > HORIZON;
  for (let minute = 1; minute <= 1440; minute++) {
    const ms = dayStart + minute * 6e4;
    const up = sunAltitude(ms, place) > HORIZON;
    if (up && !wasUp) rise = ms;
    if (!up && wasUp) set = ms;
    wasUp = up;
  }
  return rise !== null && set !== null ? { rise, set } : null;
}

/** The place the device's time zone is named after, or one guessed from the clock where it names none. */
export function placeOfTimeZone(): Place {
  const city = Intl.DateTimeFormat().resolvedOptions().timeZone?.split("/").pop();
  const entry = city ? ZONE_PLACES.split(",").find((e) => e.startsWith(`${city} `)) : undefined;
  if (!entry) return { lat: 35, lon: -new Date().getTimezoneOffset() / 4 };
  const [, lat, lon] = entry.split(" ");
  return { lat: Number(lat), lon: Number(lon) };
}

const COORDINATE_RE =
  /(-?\d+(?:\.\d+)?)(?:\s*[°º度]\s*(?:(\d+(?:\.\d+)?)\s*['′’分]\s*(?:(\d+(?:\.\d+)?)\s*(?:["″”秒]|''|′′|’’))?)?)?/g;

/**
 * Reads a latitude and longitude as map apps write them, in decimals or degrees, minutes and
 * seconds, with or without compass letters. Null when the text is not a point on the globe.
 */
export function parsePlace(text: string): Place | null {
  // Before NFKC, which would split º into a plain "o".
  const plain = text.replace(/º/g, "°").normalize("NFKC").replace(/\u2212/g, "-");
  const values = [...plain.matchAll(COORDINATE_RE)].map(([, degrees, minutes, seconds]) => {
    const whole = Number(degrees);
    const part = Number(minutes ?? 0) / 60 + Number(seconds ?? 0) / 3600;
    return degrees.startsWith("-") ? whole - part : whole + part;
  });
  if (values.length !== 2) return null;
  // O is west in French, Italian, Portuguese and Spanish.
  const letters = plain.match(/[NSEWO北南東西]/g) ?? [];
  if (letters.length === 2) {
    letters.forEach((letter, i) => {
      if (/[SWO南西]/.test(letter)) values[i] = -values[i];
    });
    if (/[EWO東西]/.test(letters[0])) values.reverse();
  }
  const [lat, lon] = values;
  return Math.abs(lat) <= 90 && Math.abs(lon) <= 180 ? { lat, lon } : null;
}

/** A place as it is stored: a tenth of a degree, about 10 km, so that no one's home is written down. */
export function formatPlace({ lat, lon }: Place): string {
  return `${lat.toFixed(1)}/${lon.toFixed(1)}`;
}

// Sun altitude, then an OKLab color: deep night, night, dusk, horizon, low sun, day. The lightness is absolute
// on a dark card and an offset from the card's own on a light one.
type SkyStop = [altitude: number, l: number, a: number, b: number];
const LIGHT_MORNING: SkyStop[] = [
  [-40, -0.13, -0.0104, -0.0844],
  [-14, -0.055, -0.025, -0.0433],
  [-7, -0.035, 0.0039, -0.0448],
  [-1, -0.035, 0.0594, 0.0084],
  [5, -0.04, 0.035, 0.0606],
  [14, -0.045, 0.0033, 0.0949],
];
// The setting sun is more orange than the rising one. On a dark card both stay pink.
const LIGHT_EVENING: SkyStop[] = [
  [-40, -0.13, -0.0104, -0.0844],
  [-14, -0.055, -0.025, -0.0433],
  [-7, -0.035, 0.0154, -0.0423],
  [-1, -0.035, 0.0551, 0.0344],
  [5, -0.04, 0.0329, 0.0674],
  [14, -0.045, 0.0033, 0.0949],
];
const DARK_SKY: SkyStop[] = [
  [-40, 0.31, -0.0122, -0.0993],
  [-14, 0.36, -0.0194, -0.0724],
  [-7, 0.38, 0.0233, -0.0639],
  [-1, 0.42, 0.0709, -0.0125],
  [5, 0.46, 0.046, 0.0386],
  [14, 0.48, 0.009, 0.0512],
];

function skyAt(stops: SkyStop[], altitude: number): [number, number, number] {
  const above = stops.findIndex((stop) => altitude <= stop[0]);
  const to = stops[above === -1 ? stops.length - 1 : above];
  const from = stops[above === -1 ? stops.length - 1 : Math.max(0, above - 1)];
  const ratio = to === from ? 0 : (altitude - from[0]) / (to[0] - from[0]);
  const mix = (i: 1 | 2 | 3): number => from[i] + (to[i] - from[i]) * ratio;
  return [mix(1), mix(2), mix(3)];
}

// Opacity of each band, from a card's bottom edge up. Hard-edged bands read as flat paper, where a
// smooth fade reads as shading; together they end below the post text.
const BANDS = [0.8, 0.52, 0.25];
// A fixed height, so that a tall post is coloured no further up than a short one; styles.css keeps
// room for it in notes. Not in em, as each place a post is drawn has its own font size.
const BAND_HEIGHT = 0.72;
// Each band shows the sky a little later than the one below it, as the timeline runs upward.
const BAND_MS = 12 * 60_000;

/**
 * The sky from the moment of a post onward, as a background image rising from a card's bottom edge.
 * It is thinned until the muted text lying on it keeps most of its lightness gap.
 */
export function skyGradient(postedAt: number, place: Place, bg: string, muted: string): string {
  const bgL = oklabLightness(bg);
  const dark = bgL < 0.6;
  const textL = oklabLightness(muted);
  const needed = Math.abs(bgL - textL) * 0.8;
  const rising = sunAltitude(postedAt + 6e4, place) > sunAltitude(postedAt, place);
  const sky = dark ? DARK_SKY : rising ? LIGHT_MORNING : LIGHT_EVENING;
  const bands = BANDS.map((share, i) => {
    const altitude = sunAltitude(postedAt + i * BAND_MS, place);
    const [l, a, b] = skyAt(sky, altitude);
    const color = oklabToHex(dark ? l : Math.min(0.97, bgL + l), a, b);
    const gapWith = (strength: number): number =>
      Math.abs(oklabLightness(blendColor(bg, color, strength * 0.55)) - textL);
    let strength = 1;
    while (strength > 0.3 && gapWith(strength) < needed) strength -= 0.05;
    const at = (step: number): string => `calc(var(--wrot-font-text, 14px) * ${(step * BAND_HEIGHT).toFixed(2)})`;
    return `${hexRgba(color, Math.round(strength * share * 100) / 100)} ${at(i)} ${at(i + 1)}`;
  });
  return `linear-gradient(to top, ${bands.join(", ")}, transparent 0)`;
}
