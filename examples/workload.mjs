const endpoint = process.env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT;
const regions = ["east", "west", "east"];
const metric = {
  name: "checkout.requests",
  sum: {
    aggregationTemporality: 1,
    isMonotonic: true,
    dataPoints: regions.map((region, i) => ({
      attributes: [{ key: "region", value: { stringValue: region } }],
      timeUnixNano: String(1700000000000000000n + BigInt(i)),
      asInt: "4",
    })),
  },
};
const response = await fetch(endpoint, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ resourceMetrics: [{ scopeMetrics: [{ metrics: [metric] }] }] }),
});
if (!response.ok) throw new Error("Metrics export failed");
