import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Bestand",
};

export default function ShowsLayout({ children }: { children: ReactNode }) {
  return children;
}
