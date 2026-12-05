import { redirect } from "next/navigation";

interface MoviesRedirectProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

/**
 * Legacy `/movies` bookmark compatibility redirect.
 * Movie search is consolidated into `/search?type=movies` with zero duplicated search UI.
 */
export default async function MoviesRedirectPage({ searchParams }: MoviesRedirectProps) {
  const resolved = await searchParams;
  const params = new URLSearchParams({ type: "movies" });
  const rawQuery = Array.isArray(resolved.q) ? resolved.q[0] : resolved.q;
  if (rawQuery?.trim()) {
    params.set("q", rawQuery.trim());
  }
  redirect(`/search?${params.toString()}`);
}
