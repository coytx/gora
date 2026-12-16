import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { Logo } from "./logo"

describe("Logo", () => {
  it("quotes the mask url, so an inlined svg data uri still draws the coil instead of a solid square", () => {
    const html = renderToStaticMarkup(<Logo scale={2} />)
    expect(html).toMatch(/mask-image:url\((&quot;|")/)
  })
})
