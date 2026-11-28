import { getArticle } from "@/lib/store";

export const dynamic = "force-dynamic";

// Full body of the X Article attached to a bookmark (kept out of the list payload).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const a = getArticle(id);
  if (!a?.text) return Response.json({ error: "not found" }, { status: 404 });
  return Response.json({ title: a.title, text: a.text });
}
