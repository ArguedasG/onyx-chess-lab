import { describe, expect, it } from "vitest";
import { roundKeepSum } from "./format";

describe("roundKeepSum", () => {
    it("rounds percentages so that they add up to 100", () => {
        expect(roundKeepSum([33.3, 33.3, 33.4])).toEqual([33, 33, 34]);
        expect(roundKeepSum([0, 0, 0])).toEqual([0, 0, 0]);
    });

    it("does not fail when the numbers fall short of the total", () => {
        expect(roundKeepSum([40, 30, 20])).toEqual([41, 31, 21]);
    });
});
