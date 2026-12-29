import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { Licenses, type LicenseData } from "./Licenses";

const data: LicenseData = {
  components: [
    {
      group: "Bundled components",
      name: "FFmpeg",
      version: "9.0.2",
      spdx: "LGPL-2.1-or-later",
      texts: [
        { file: "ffmpeg/COPYING.LGPLv2.1", text: 0 },
        { file: "ffmpeg/SOURCE-OFFER.md", text: 1 },
      ],
    },
    {
      group: "App (Rust crates)",
      name: "tauri",
      version: "2.1.0",
      spdx: "Apache-2.0 OR MIT",
      texts: [{ file: "LICENSE_MIT", text: 2 }],
    },
    {
      group: "App (Rust crates)",
      name: "serde",
      version: "1.0.0",
      spdx: "MIT",
      texts: [{ file: "LICENSE", text: 2 }],
    },
    {
      group: "Interface (npm packages)",
      name: "@tauri-apps/api",
      version: "2.13.0",
      spdx: "MIT",
      texts: [{ file: "LICENSE", text: 2 }],
    },
  ],
  texts: ["the LGPL text", "the source offer", "tauri's MIT"],
};

async function open(load: (() => Promise<LicenseData>) | null): Promise<void> {
  await act(async () => {
    render(<Licenses load={load} />);
  });
}

const category = (name: string): HTMLElement =>
  screen.getByRole("button", { name });
const PARTS = "Included parts 1 package";
const RUST = "App, Rust packages 2 packages";

function search(text: string): void {
  fireEvent.change(screen.getByRole("searchbox", { name: "Find a package" }), {
    target: { value: text },
  });
}

it("shows every category closed, in plain words, with its count", async () => {
  await open(() => Promise.resolve(data));
  for (const name of [PARTS, RUST, "Interface packages 1 package"]) {
    expect(category(name)).toHaveAttribute("aria-expanded", "false");
  }
  expect(screen.queryByText("FFmpeg 9.0.2")).toBeNull();
});

it("opens one category at a time, with each package's version and license", async () => {
  await open(() => Promise.resolve(data));
  fireEvent.click(category(PARTS));
  expect(category(PARTS)).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("FFmpeg 9.0.2")).toBeInTheDocument();
  expect(screen.getByText("LGPL-2.1-or-later")).toBeInTheDocument();

  fireEvent.click(category(RUST));
  expect(category(PARTS)).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText("FFmpeg 9.0.2")).toBeNull();
  expect(screen.getByText("tauri 2.1.0")).toBeInTheDocument();

  fireEvent.click(category(RUST));
  expect(screen.queryByText("tauri 2.1.0")).toBeNull();
});

it("shows a component's license text and source offer when opened", async () => {
  await open(() => Promise.resolve(data));
  fireEvent.click(category(PARTS));
  expect(screen.queryByText("the LGPL text")).not.toBeInTheDocument();
  fireEvent.click(screen.getByText("FFmpeg 9.0.2"));
  expect(await screen.findByText("the LGPL text")).toBeInTheDocument();
  expect(screen.getByText("the source offer")).toBeInTheDocument();
  expect(screen.queryByText("tauri's MIT")).not.toBeInTheDocument();
});

it("finds packages in all categories and opens the matching ones", async () => {
  await open(() => Promise.resolve(data));
  search(" TAURI ");
  expect(screen.getByText("tauri 2.1.0")).toBeInTheDocument();
  expect(screen.getByText("@tauri-apps/api 2.13.0")).toBeInTheDocument();
  expect(screen.queryByText("serde 1.0.0")).toBeNull();
  expect(screen.queryByRole("button", { name: /^Included/ })).toBeNull();
  expect(screen.getByText("2 packages found.")).toHaveAttribute(
    "aria-live",
    "polite",
  );

  // A match can be folded away, without closing the other.
  fireEvent.click(category("App, Rust packages 1 of 2 packages"));
  expect(screen.queryByText("tauri 2.1.0")).toBeNull();
  expect(screen.getByText("@tauri-apps/api 2.13.0")).toBeInTheDocument();

  search("");
  expect(category(RUST)).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(/found/)).toBeNull();
});

it("says so when no package matches", async () => {
  await open(() => Promise.resolve(data));
  search("nothing like it");
  expect(screen.getByText("No package found.")).toBeInTheDocument();
  expect(screen.queryAllByRole("button")).toEqual([]);
});

it("says so in a dev run where the list was never generated", async () => {
  await open(null);
  expect(screen.getByRole("status")).toHaveTextContent("just licenses");
  expect(screen.queryByRole("searchbox")).toBeNull();
});

it("says so when the list cannot be read", async () => {
  await open(() => Promise.reject(new Error("gone")));
  expect(screen.getByRole("alert")).toHaveTextContent("could not be read");
});

it("says on the page that the weights are included without a license", () => {
  render(<Licenses load={null} />);
  const licenses = screen.getByRole("region", { name: "Licenses" });
  expect(licenses).toHaveTextContent("are included in this app");
  expect(licenses).toHaveTextContent("No license was granted for them");
  expect(licenses).toHaveTextContent("Before you sell music");
  expect(licenses).not.toHaveTextContent(/permission/i);
});
