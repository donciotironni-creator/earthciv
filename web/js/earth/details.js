import { DATA_URL, loadJSON } from "../app/edition-index.js";
import { compact, int, pct } from "../format.js";

const requested = new Map();

function read(edition, file) {
  const url = new URL(`${edition}/${file}.json`, DATA_URL);
  if (!requested.has(url.href)) {
    requested.set(url.href, loadJSON(url).catch((error) => {
      requested.delete(url.href);
      throw error;
    }));
  }
  return requested.get(url.href);
}

// Load only the selected place's edition. Figures keep the years and GDP units of their own source.
export async function placeFacts(edition, kind, key) {
  const file = kind === "city" ? "cities" : kind === "region" ? "states" : null;
  const [source, records] = await Promise.all([
    read(edition.id, "nation"),
    file ? read(edition.id, file) : null,
  ]);
  const record = file
    ? records.find((row) => String(kind === "city" ? row.id : row.abbr) === key)
    : source.nation;
  if (!record) return [];

  const facts = [];
  const add = (label, value, format, year) => {
    if (Number.isFinite(value)) facts.push([year ? `${label} (${year})` : label, format(value)]);
  };
  const years = record.growth_years || [];
  if (kind !== "city") add("Population", record.population, int, years[1] ?? source.year);
  add("Population change", record.growth, pct, years.length === 2 ? years.join("–") : null);
  add("Residents per km²", record.density, (value) => value.toLocaleString("en-US"));
  add("Land area (km²)", record.land_km2, int);
  if (Number.isFinite(record.unemployment)) {
    add("Unemployment", record.unemployment, pct, record.unemployment_year ?? source.year);
  } else {
    add("Census unemployment", record.unemployment_census, pct, source.census_year);
  }
  const currency = source.yields?.find((item) => item.key === "gold")?.unit;
  if (/^[a-z]{3}$/i.test(currency || "")) {
    const real = /real GDP/i.test(source.gdp_vintage || "");
    add(real ? "Real GDP" : "GDP", record.gdp, (value) => `${currency.toUpperCase()} ${compact(value)}`, record.gdp_year);
  }
  return facts;
}
