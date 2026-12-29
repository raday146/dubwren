/** The lobby's sky with the logo (SPEC §5.3): the Library's header, and the opening over it. */
import { useEffect } from "react";

import { APP_NAME } from "./appName";

function Landscape(): React.JSX.Element {
  return (
    <svg
      className="landscape"
      viewBox="0 0 1440 900"
      preserveAspectRatio="xMidYMax slice"
      aria-hidden="true"
    >
      <rect className="dusk" y="640" width="1440" height="260" />
      <rect className="glow" y="760" width="1440" height="140" />
      <circle className="sun" cx="1130" cy="752" r="74" />
      <path
        className="far"
        d="M0 742c60-34 118-20 148 6 26-52 104-58 140-14 40-28 96-14 108 26 44-16 92-4 112 24 60 6 110 40 150 116H0z"
      />
      <path
        className="middle"
        d="M700 900c30-60 70-92 124-88 24-52 92-58 122-24 22-58 120-66 156-10 44-26 100-8 112 28 60-18 150-20 226 14v80z"
      />
      <path
        className="near"
        d="M0 846c80-30 170-26 214-2 30-54 128-56 164-8 56-26 118-8 138 20 90-20 240-24 340 0 130-20 380-16 584 6v40H0z"
      />
    </svg>
  );
}

function LogoMark(): React.JSX.Element {
  return (
    <svg width="68" height="60" viewBox="0 0 68 60" aria-hidden="true">
      <path d="M4 20v20M16 8v44M28 16v28M40 2v56M52 14v32M64 22v16" />
    </svg>
  );
}

/** The Library's header. */
export function Sky(): React.JSX.Element {
  return (
    <header className="sky">
      <Landscape />
      <div className="logo">
        <LogoMark />
        <h1>{APP_NAME}</h1>
      </div>
    </header>
  );
}

/** The whole animation, as in theme.css; SPEC §5.3 allows 700 ms at most. */
export const OPENING_MS = 700;

/**
 * The sky fills the window and shrinks into the header under it. Only a picture: the Library is
 * already there, and takes keys and clicks while this plays.
 */
export function Opening({ onDone }: { onDone: () => void }): React.JSX.Element {
  useEffect(() => {
    const timer = setTimeout(onDone, OPENING_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [onDone]);
  return (
    <div
      className="lobby opening"
      data-testid="opening"
      aria-hidden="true"
      inert
    >
      <div className="opening-sky">
        <Landscape />
      </div>
      <div className="logo">
        <LogoMark />
        <span>{APP_NAME}</span>
      </div>
    </div>
  );
}
