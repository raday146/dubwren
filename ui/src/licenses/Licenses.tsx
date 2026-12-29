import { useEffect, useId, useState } from "react";

/**
 * Settings ▸ Licenses (SPEC §5.3, §6 R4, §9): every shipped component with its license text.
 * `generated.json` is written by `scripts/gen-licenses.mjs`, which every `npm run build` runs.
 */

interface Component {
  group: string;
  name: string;
  version?: string;
  spdx?: string;
  homepage?: string;
  note?: string;
  texts: { file: string; text: number }[];
}

export interface LicenseData {
  components: Component[];
  texts: string[];
}

// A glob, so that typecheck and tests work before the file exists. Loaded only when asked for.
const generated = import.meta.glob<LicenseData>("./generated.json", {
  import: "default",
})["./generated.json"];

/** The generated groups in plain words; one that is not listed goes by its own name. */
const CATEGORIES: Record<string, string> = {
  "Bundled components": "Included parts",
  "App (Rust crates)": "App, Rust packages",
  "Interface (npm packages)": "Interface packages",
  "Audio engine (Python)": "Audio engine, Python packages",
  "Separation engine (Python)": "Separation engine, Python packages",
};

function packages(n: number): string {
  return `${String(n)} ${n === 1 ? "package" : "packages"}`;
}

function Entry({
  component,
  texts,
}: {
  component: Component;
  texts: string[];
}): React.JSX.Element {
  // Hundreds of license texts: only the opened ones are put in the page.
  const [open, setOpen] = useState(false);
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span>
          {component.name} {component.version}
        </span>{" "}
        <small>{component.spdx}</small>
      </summary>
      {open && (
        <>
          {component.homepage && <p>{component.homepage}</p>}
          {component.note && <p>{component.note}</p>}
          {component.texts.map(({ file, text }) => (
            <div key={file}>
              <h4>{file}</h4>
              <pre className="license-text">{texts[text]}</pre>
            </div>
          ))}
        </>
      )}
    </details>
  );
}

function Category({
  group,
  shown,
  total,
  texts,
  open,
  onToggle,
}: {
  group: string;
  /** The packages to list: all of them, or the ones a search found. */
  shown: Component[];
  total: number;
  texts: string[];
  open: boolean;
  onToggle: () => void;
}): React.JSX.Element {
  const id = useId();
  return (
    <div className="category">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          onClick={onToggle}
        >
          <span className="turn" aria-hidden="true">
            ›
          </span>
          <span>{CATEGORIES[group] ?? group}</span>{" "}
          <span className="info">
            {shown.length < total && `${String(shown.length)} of `}
            {packages(total)}
          </span>
        </button>
      </h3>
      {open && (
        <div id={id} className="slide">
          <div className="packages">
            {shown.map((c) => (
              <Entry
                key={`${c.name} ${c.version ?? ""}`}
                component={c}
                texts={texts}
              />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function LicenseList({ data }: { data: LicenseData }): React.JSX.Element {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const wanted = query.trim().toLowerCase();

  const find = (text: string): Component[] =>
    data.components.filter((c) => c.name.toLowerCase().includes(text));
  const found = find(wanted);
  const groups = [...new Set(found.map((c) => c.group))];

  const search = (next: string): void => {
    setQuery(next);
    const text = next.trim().toLowerCase();
    // Every category with a match opens; without a search all are closed again.
    setOpen(new Set(text ? find(text).map((c) => c.group) : []));
  };
  const toggle = (group: string): void => {
    // One at a time, but a search keeps its other matches open.
    const next = new Set(wanted || open.has(group) ? open : []);
    if (!next.delete(group)) next.add(group);
    setOpen(next);
  };

  return (
    <>
      <input
        type="search"
        aria-label="Find a package"
        placeholder="Find a package"
        spellCheck={false}
        value={query}
        onChange={(e) => search(e.target.value)}
      />
      <p className="info" aria-live="polite">
        {wanted &&
          (found.length
            ? `${packages(found.length)} found.`
            : "No package found.")}
      </p>
      {groups.length > 0 && (
        <div className="categories">
          {groups.map((group) => (
            <Category
              key={group}
              group={group}
              shown={found.filter((c) => c.group === group)}
              total={data.components.filter((c) => c.group === group).length}
              texts={data.texts}
              open={open.has(group)}
              onToggle={() => toggle(group)}
            />
          ))}
        </div>
      )}
    </>
  );
}

/** What no license covers, said in full on the page and not behind a click. */
function Weights(): React.JSX.Element {
  return (
    <>
      <p>
        The Demucs model weights that split your songs are included in this app.{" "}
        <strong>No license was granted for them.</strong> Demucs&apos;s
        maintainer wrote: &quot;The license of the weights is not clear&quot;
        and &quot;I sadly cannot help granting a license&quot;
        (github.com/adefossez/demucs#license), and in 2022 that they are
        &quot;provided only for scientific purposes&quot;
        (github.com/facebookresearch/demucs/issues/327#issuecomment-1134828611).
      </p>
      <p>
        Before you sell music made with these stems, check that you have the
        right to.
      </p>
    </>
  );
}

export function Licenses({
  load = generated ?? null,
}: {
  load?: (() => Promise<LicenseData>) | null;
}): React.JSX.Element {
  const [data, setData] = useState<LicenseData>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    load?.()
      .then((loaded) => {
        if (alive) setData(loaded);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [load]);

  return (
    <section className="licenses" aria-labelledby="licenses">
      <h2 id="licenses">Licenses</h2>
      <Weights />
      {!load && (
        <p role="status" className="info">
          The license list is generated at build time. In a dev run, create it
          with <code>just licenses</code>.
        </p>
      )}
      {failed && <p role="alert">The license list could not be read.</p>}
      {data && <LicenseList data={data} />}
    </section>
  );
}
