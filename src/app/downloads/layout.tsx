import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Downloads",
};

export default function DownloadsLayout({ children }: { children: ReactNode }) {
  return children;
}
