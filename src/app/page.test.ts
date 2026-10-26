import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import HomePage from "./page";

describe("home page smoke", () => {
  it("renders the foundation status", () => {
    const html = renderToStaticMarkup(HomePage());

    expect(html).toContain("<h1>Uno spazio chiaro per il tuo lavoro.</h1>");
    expect(html).toContain("Vai alla dashboard");
  });
});
