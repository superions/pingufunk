import type { Metadata } from "next";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: "Rulesets",
};

export default function RulesetsLayout({ children }: { children: ReactNode }) {
  return children;
}
