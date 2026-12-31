import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Diagnose",
};

export default function LogsLayout({ children }: { children: ReactNode }) {
  return children;
}
