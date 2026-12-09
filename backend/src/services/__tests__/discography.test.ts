import { discographyReleaseGroups } from "../discography";

const kept = (secondary?: string[]) => discographyReleaseGroups([{ id: "rg", "secondary-types": secondary }]).length === 1;

describe("the discography filter", () => {
    it.each([undefined, [], ["Studio"], ["live"]])("keeps a release group with secondary types %p", (types) => {
        expect(kept(types as string[] | undefined)).toBe(true);
    });

    it.each([
        "Live", "Compilation", "Soundtrack", "Remix", "DJ-mix", "Mixtape/Street",
        "Demo", "Interview", "Audio drama", "Audiobook", "Spokenword",
    ])("drops a release group with the secondary type %s", (type) => {
        expect(kept([type])).toBe(false);
        expect(kept(["Live", type])).toBe(false);
    });

    it("filters a list and leaves the order alone", () => {
        const list = [{ id: "a" }, { id: "b", "secondary-types": ["Demo"] }, { id: "c", "secondary-types": [] }];
        expect(discographyReleaseGroups(list).map((r) => r.id)).toEqual(["a", "c"]);
    });
});
