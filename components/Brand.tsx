import Link from "next/link";
import { PanelsTopLeft } from "lucide-react";

export default function Brand() {
  return (
    <Link href="/welcome" className="brand">
      <span>
        <PanelsTopLeft size={19} />
      </span>
      Interview Room
    </Link>
  );
}
