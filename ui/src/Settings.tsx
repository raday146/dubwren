import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

import { APP_NAME, APP_VERSION } from "./appName";
import { Licenses } from "./licenses/Licenses";
import { setShowsOpening, showsOpening } from "./preferences";

/** Settings (SPEC §5.3): Appearance, the licenses, and the versions at the bottom. */

function Appearance(): React.JSX.Element {
  const [opening, setOpening] = useState(showsOpening);
  return (
    <section className="card" aria-labelledby="appearance">
      <h2 id="appearance">Appearance</h2>
      <label className="check">
        <input
          type="checkbox"
          checked={opening}
          onChange={(e) => {
            setOpening(e.target.checked);
            setShowsOpening(e.target.checked);
          }}
        />
        Show the opening animation
      </label>
    </section>
  );
}

interface EngineHello {
  version: string;
}

/** The app's version and the audio engine's (`engine_hello`); shown here and nowhere else. */
function Versions(): React.JSX.Element {
  const [engine, setEngine] = useState("…");

  useEffect(() => {
    invoke<EngineHello>("engine_hello")
      .then((hello) => {
        setEngine(hello.version);
      })
      .catch(() => {
        setEngine("unavailable");
      });
  }, []);

  return (
    <footer className="info">
      {`${APP_NAME} ${APP_VERSION} · Audio engine ${engine}`}
    </footer>
  );
}

export function Settings({
  onClose,
}: {
  onClose: () => void;
}): React.JSX.Element {
  return (
    <div className="lobby lobby-screen settings">
      <header className="screen-header">
        <button type="button" className="back" onClick={onClose}>
          ← Library
        </button>
        <h1>Settings</h1>
      </header>
      <div className="setting-cards">
        <Appearance />
      </div>
      <Licenses />
      <Versions />
    </div>
  );
}
