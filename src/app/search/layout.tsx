import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Suche",
};

export default function SearchLayout({ children }: { children: ReactNode }) {
  return children;
}
