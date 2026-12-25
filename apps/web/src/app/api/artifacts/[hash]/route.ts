import { NextRequest, NextResponse } from "next/server";
import { ArtifactStore } from "@replayloom/artifact-store";
import { getStore } from "@replayloom/task-runtime";

export const dynamic = "force-dynamic";

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ hash: string }> },
) {
  const { hash } = await params;
  if (!/^[a-f0-9]{64}$/.test(hash)) {
    return NextResponse.json({ error: "invalid artifact hash" }, { status: 400 });
  }
  const store = getStore();
  const record = store.getArtifactByHash(hash);
  const artifactStore = new ArtifactStore();
  if (!artifactStore.has(hash)) {
    return NextResponse.json({ error: "artifact not found" }, { status: 404 });
  }
  const data = artifactStore.get(hash);
  const download = req.nextUrl.searchParams.get("download") === "1";
  const filename =
    req.nextUrl.searchParams.get("name") ?? record?.name ?? `${hash.slice(0, 12)}.bin`;
  const headers = new Headers({
    "Content-Type": record?.mime ?? "application/octet-stream",
    "Content-Length": String(data.length),
    "Cache-Control": "public, max-age=31536000, immutable",
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename.replace(/["\\]/g, "_")}"`,
  });
  return new Response(new Uint8Array(data), { headers });
}
