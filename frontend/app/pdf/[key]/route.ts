import fs from "node:fs";
import { linkPdfPath } from "@/lib/store";

export const dynamic = "force-dynamic";

// A linked PDF kept by exporter/links.ts (bookmarks-data/pdfs/<key>.pdf).
export async function GET(_req: Request, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const path = linkPdfPath(key);
  if (!path) return new Response("not found", { status: 404 });
  return new Response(fs.readFileSync(path), {
    headers: {
      "content-type": "application/pdf",
      "content-disposition": `inline; filename="${key}.pdf"`,
      "cache-control": "private, max-age=86400",
    },
  });
}
