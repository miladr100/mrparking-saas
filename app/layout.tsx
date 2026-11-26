import "./style.css";
import { DEFAULT_LOCALE } from "../lib/i18n";
export const metadata = {
  title: "Estacionamiento",
  manifest: "/manifest.webmanifest",
};
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <html lang={DEFAULT_LOCALE}>
      <body>{children}</body>
    </html>
  );
}
