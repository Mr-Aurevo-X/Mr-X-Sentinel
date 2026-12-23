import { describe, expect, it } from "vitest";
import { defaultGuildConfig } from "@sentinel/shared";
import { changedFeatures } from "./config-client";

describe("changedFeatures", () => {
  it("sends only the modules changed on this page", () => {
    const { features } = defaultGuildConfig();
    expect(changedFeatures(features, { ...features, music: !features.music })).toEqual({
      music: !features.music,
    });
    expect(changedFeatures(features, { ...features })).toEqual({});
  });
});
