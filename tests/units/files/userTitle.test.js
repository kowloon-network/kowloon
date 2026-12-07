import { userTitle } from "../../../methods/files/resolveAttachment.js";

// A media title is only what the person typed -- never the uploaded filename.
describe("userTitle", () => {
  test("keeps a real title", () => {
    expect(userTitle("  Sunset over the harbour ", "IMG_4213.jpg")).toBe("Sunset over the harbour");
  });

  test("drops a title that is just the filename", () => {
    expect(userTitle("IMG_4213.jpg", "IMG_4213.jpg")).toBe("");
    expect(userTitle("img_4213.HEIC", "IMG_4213.jpg")).toBe("");
  });

  test("keeps a typed title that only matches the name without extension", () => {
    expect(userTitle("one", "one.png")).toBe("one");
  });

  test("passes through missing and empty titles", () => {
    expect(userTitle(undefined, "a.jpg")).toBeUndefined();
    expect(userTitle(null, "a.jpg")).toBeUndefined();
    expect(userTitle("", "a.jpg")).toBe("");
    expect(userTitle("a.jpg", undefined)).toBe("a.jpg");
  });
});
