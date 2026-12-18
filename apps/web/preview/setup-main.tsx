import { createRoot } from "react-dom/client";
import "../src/ui/styles.css";
import { ServerSetup } from "../src/pages/ServerSetup";
import { useTheme } from "../src/hooks/useTheme";

function Preview() {
  useTheme();
  return <ServerSetup onSaved={() => undefined} />;
}

createRoot(document.getElementById("root")!).render(<Preview />);
