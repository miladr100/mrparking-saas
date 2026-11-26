import { notFound } from "next/navigation";
import RemoteConsole from "./console";

export const dynamic = "force-dynamic";

export default function RemotePage() {
  if (process.env.APP_MODE !== "cloud" || process.env.CLOUD_ROLE !== "hybrid_replica") notFound();
  return <RemoteConsole />;
}
