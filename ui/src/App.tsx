import { useCallback, useState } from "react";

import { showsOpening } from "./preferences";
import { Opening } from "./Sky";
import { Studio } from "./Studio";
import Tooltip from "./Tooltip";

export default function App(): React.JSX.Element {
  // Decided once, at the cold start: the opening never comes back (SPEC §5.3).
  const [opening, setOpening] = useState(
    () =>
      showsOpening() &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const endOpening = useCallback(() => {
    setOpening(false);
  }, []);

  return (
    <>
      <Studio />
      {opening && <Opening onDone={endOpening} />}
      <Tooltip />
    </>
  );
}
