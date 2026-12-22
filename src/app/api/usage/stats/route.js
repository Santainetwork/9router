import { getUsageStats } from "@/lib/usageDb";
import { parseUsageQuery } from "../usageQuery";

export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

export async function GET(request) {
  try {
    const { period, keyId, error } = parseUsageQuery(request);
    if (error) return Response.json({ error }, { status: 400, headers });

    const result = await getUsageStats(period, keyId);
    if (result === null) {
      return Response.json({ error: "Unknown keyId" }, { status: 404, headers });
    }
    return Response.json(result, { headers });
  } catch (error) {
    console.error("[API] Failed to get usage stats:", error);
    return Response.json({ error: "Failed to fetch usage stats" }, { status: 500, headers });
  }
}
