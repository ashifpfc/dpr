# PC311_W_TY — Solar & Grid Command Center

Build **4.1.0** · a live monitoring dashboard for a rooftop net-metering solar plant.

The dashboard shows generation, household consumption, grid import and export,
self-sufficiency, tariff savings and avoided CO₂ — with an animated energy-flow
diagram, live power trend, day-by-day register and CSV export.

## Files

| File | Purpose |
|---|---|
| `Code.gs` | Server side. Builds the workbook, stores readings, serves the dashboard and a small read/write API. |
| `index.html` | The dashboard itself. Runs hosted or as a static page linked to the backend. |

## Installing the backend

1. Create a new spreadsheet, then open its script editor.
2. Replace the default script with the contents of `Code.gs`.
3. Add an HTML file named exactly `index` and paste `index.html` into it.
4. Save, then deploy as a web app — execute as yourself, access set to anyone.
5. Open the deployment address. Every sheet, header and configuration row is
   created automatically on first run.

## Using this static copy

This page can also run straight from the hosted link. On first open press
**Connect** and paste the deployment address ending in `/exec`. The link is
remembered in the browser, so it only has to be done once per device.

A direct link also works:

```
https://<user>.github.io/solar/?api=https://script.../exec
```

## Configuration

Nothing is hard coded. Tariff, export credit, currency, plant capacity,
consumer details, daylight window, emission factor and both refresh intervals
live in the `System_Config` sheet and can be edited from the Settings panel
inside the dashboard.

## Sending readings from a meter

Readings can be posted from any device or automation:

```
POST  <deployment address>
{
  "solar_power": 2400,
  "consumption_power": 1250,
  "forward_energy": 0.0035,
  "reverse_energy": 0.0019,
  "solar_kwh": 0.0067,
  "voltage": 231.4
}
```

Each day keeps a single accumulating row, so the workbook stays small however
long the system runs.

## Notes

- Solar output is held at zero outside the configured daylight window, so night
  readings never inflate generation figures.
- The graph refreshes locally every few seconds while energy totals are batched
  and written once per sync interval, which keeps the daily script quota intact.
- Anyone holding the deployment address can read and write the workbook, so
  treat it as a private address.
