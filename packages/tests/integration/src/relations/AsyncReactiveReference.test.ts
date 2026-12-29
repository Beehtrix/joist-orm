import { Deferred } from "joist-orm";
import { Author, Critic, type EntityManager, newCritic, newTag } from "src/entities";
import { insertAuthor, insertCritic, insertTag, select } from "src/entities/inserts";
import { newEntityManager } from "src/testEm";

describe("AsyncReactiveReference", () => {
  it("creates its target with findOrCreate when one doesn't exist", async () => {
    // Given a new critic, and no tag with their name
    const em = newEntityManager();
    const c = newCritic(em, { name: "c1" });
    // When the critic is flushed
    await em.flush();
    // Then the critic points to a newly-created tag with their name
    expect(c.nameTag.get).toMatchEntity({ id: "t:1", name: "c1" });
  });

  it("persists the created target", async () => {
    // Given a new critic, and no tag with their name
    const em = newEntityManager();
    newCritic(em, { name: "c1" });
    // When the critic is flushed
    await em.flush();
    // Then the critic's row points to the new tag
    expect(await select("critics")).toMatchObject([{ id: 1, name: "c1", name_tag_id: 1 }]);
  });

  it("finds an existing target in the database", async () => {
    // Given a tag that already has the critic's name
    await insertTag({ name: "c1" });
    const em = newEntityManager();
    // And a new critic with that name
    const c = newCritic(em, { name: "c1" });
    // When the critic is flushed
    await em.flush();
    // Then the critic points to the existing tag, instead of a second "c1" tag
    expect(c.nameTag.get).toMatchEntity({ id: "t:1", name: "c1" });
  });

  it("shares a created target across entities in the same flush", async () => {
    // Given two new critics with the same name, and no tag with that name
    const em = newEntityManager();
    newCritic(em, { name: "c1" });
    newCritic(em, { name: "c1" });
    // When both critics are flushed
    await em.flush();
    // Then only one tag is created
    expect(await select("tags")).toMatchObject([{ id: 1, name: "c1" }]);
  });

  it("finds or creates a new target when its hint changes", async () => {
    // Given a critic that points to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1", "nameTag");
    // When the critic is renamed
    c.name = "c2";
    await em.flush();
    // Then the critic points to a newly-created tag with their new name
    expect(c.nameTag.get).toMatchEntity({ id: "t:2", name: "c2" });
  });

  it("finds or creates a new target when loaded after its hint changes", async () => {
    // Given a critic that points to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // And the critic is renamed, but not flushed
    c.name = "c2";
    // When the reference is loaded
    const tag = await c.nameTag.load();
    // Then it creates the new name's tag, like a ReactiveReference recalculates when loaded
    expect(tag).toMatchEntity({ name: "c2" });
  });

  it("cannot be accessed on a new entity before flush", async () => {
    // Given a new critic
    const em = newEntityManager();
    const c = newCritic(em, { name: "c1" });
    // When the reference is accessed before the critic is flushed
    // Then it fails because the target has not been found or created yet
    expect(() => c.nameTag.get).toThrow("Critic#1.nameTag has not been derived yet");
  });

  it("finds or creates its target from em.recalc", async () => {
    // Given a critic whose tag was never calculated, i.e. a newly-added column
    await insertCritic({ name: "c1" });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // When the critic is explicitly recalculated and flushed
    await em.recalc(c);
    await em.flush();
    // Then the critic's row points to a newly-created tag with their name
    expect(await select("critics")).toMatchObject([{ id: 1, name: "c1", name_tag_id: 1 }]);
  });

  it("returns the stored target when loaded without changes", async () => {
    // Given a critic that points to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // When the reference is loaded without the critic changing
    const tag = await c.nameTag.load();
    // Then it returns the stored tag
    expect(tag).toMatchEntity({ id: "t:1", name: "c1" });
  });

  it("does not rerun findOrCreate when loaded again without changes", async () => {
    // Given a critic that is renamed, and whose reference was loaded with the new name
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    c.name = "c2";
    await c.nameTag.load();
    // When the reference is loaded again
    await c.nameTag.load();
    // Then it only found or created the tag the first time
    expect(c.transientFields.nameTagCalcInvoked).toBe(1);
  });

  it("populate uses the stored target even after its hint changes", async () => {
    // Given a critic that points to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // And the critic is renamed, but not flushed
    c.name = "c2";
    // When the reference is populated
    await em.populate(c, "nameTag");
    // Then it uses the stored tag, instead of finding or creating the new name's tag
    expect(c.transientFields.nameTagCalcInvoked).toBe(0);
  });

  it("reports itself as not fresh while dirty, and recalculates again after a second rename", async () => {
    // Given a critic pointing to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1", "nameTag");
    // When the critic is renamed without loading nameTag yet
    c.name = "c2";
    // Then nameTag stays loaded with the stored tag, but reports itself as not fresh
    expect(c.nameTag.isLoaded).toBe(true);
    expect((c.nameTag as any).isLoadedForRecalc).toBe(false);
    // When we load nameTag
    await c.nameTag.load();
    // Then nameTag reports itself as fresh with the new tag
    expect((c.nameTag as any).isLoadedForRecalc).toBe(true);
    expect(c.nameTag.get).toMatchEntity({ name: "c2" });
    // When the critic is renamed a second time
    c.name = "c3";
    // Then CacheManager clears the cached recalc flag so load recalculates again
    expect((c.nameTag as any).isLoadedForRecalc).toBe(false);
    await c.nameTag.load();
    expect(c.nameTag.get).toMatchEntity({ name: "c3" });
  });

  it("keeps a recalculated reference fresh across unrelated loads and writes", async () => {
    // Given a critic whose nameTag has recalculated for their new name
    await insertAuthor({ first_name: "a1" });
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    c.name = "c2";
    await c.nameTag.load();
    expect(c.transientFields.nameTagCalcInvoked).toBe(1);
    // When an unrelated author loads and changes their name
    const a = await em.load(Author, "a:1");
    a.firstName = "a2";
    // Then the critic's nameTag stays loaded and fresh without rerunning findOrCreate
    expect(c.nameTag.isLoaded).toBe(true);
    expect((c.nameTag as any).isLoadedForRecalc).toBe(true);
    expect(await c.nameTag.load()).toMatchEntity({ name: "c2" });
    expect(c.transientFields.nameTagCalcInvoked).toBe(1);
  });

  it("keeps the newer target when an older recalculation finishes after unload", async () => {
    // Given a critic whose nameTag is still looking up the tag for "Ann"
    const { em, c, lookupStarted, finishAnn } = await loadCriticWithPendingAnnLookup();
    const ann = c.nameTag.load();
    await lookupStarted;
    // And we rename the critic, unload the reference, and find the tag for "Beth"
    c.name = "Beth";
    (c.nameTag as any).unload();
    await c.nameTag.load();
    // When the older lookup finishes
    finishAnn();
    const tag = await ann;
    // Then the critic keeps the tag for "Beth"
    expect(await c.nameTag.load()).toMatchEntity({ name: "Beth" });
    // And the older caller also gets the tag for "Beth"
    expect(tag).toMatchEntity({ name: "Beth" });
    // When we flush
    await em.flush();
    // Then the critic's row points to the tag for "Beth"
    expect(await selectNameTags()).toEqual(["Beth"]);
  });

  it("finishes a forced recalculation that unload interrupts", async () => {
    // Given a critic whose stored nameTag is out of date
    await insertTag({ name: "old" });
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // And we force a recalculation
    const recalc = c.nameTag.load({ forceReload: true });
    // When we unload the reference before the recalculation finishes
    (c.nameTag as any).unload();
    // Then the recalculation still finds the tag for the critic's name
    expect(await recalc).toMatchEntity({ name: "c1" });
  });

  it("recalculates on load when its hint changed during the previous recalculation", async () => {
    // Given a critic whose nameTag is still looking up the tag for "Ann"
    const { c, lookupStarted, finishAnn } = await loadCriticWithPendingAnnLookup();
    const ann = c.nameTag.load();
    await lookupStarted;
    // And the critic is renamed before that lookup finishes
    c.name = "Beth";
    finishAnn();
    await ann;
    // When the reference is loaded again
    const tag = await c.nameTag.load();
    // Then it finds the tag for the new name
    expect(tag).toMatchEntity({ name: "Beth" });
  });

  it("saves the latest target when its hint changed during the previous recalculation", async () => {
    // Given a critic whose nameTag is still looking up the tag for "Ann"
    const { em, c, lookupStarted, finishAnn } = await loadCriticWithPendingAnnLookup();
    const ann = c.nameTag.load();
    await lookupStarted;
    // And the critic is renamed before that lookup finishes
    c.name = "Beth";
    finishAnn();
    await ann;
    // When we flush
    await em.flush();
    // Then the critic's row points to the tag for the new name
    expect(await selectNameTags()).toEqual(["Beth"]);
  });

  it("finds the latest target when loaded before an outdated recalculation finishes", async () => {
    // Given a critic whose nameTag is still looking up the tag for "Ann"
    const { em, c, lookupStarted, finishAnn } = await loadCriticWithPendingAnnLookup();
    const ann = c.nameTag.load();
    await lookupStarted;
    // And the critic is renamed
    c.name = "Beth";
    // When the reference is loaded again before the lookup for "Ann" finishes
    const beth = c.nameTag.load();
    finishAnn();
    await ann;
    // Then the second load finds the tag for the new name
    expect(await beth).toMatchEntity({ name: "Beth" });
    // When we flush
    await em.flush();
    // Then the critic's row points to the tag for the new name
    expect(await selectNameTags()).toEqual(["Beth"]);
  });

  it("shares one recalculation between concurrent loads", async () => {
    // Given a critic whose nameTag is still looking up the tag for "Ann"
    const { c, lookupStarted, finishAnn } = await loadCriticWithPendingAnnLookup();
    const first = c.nameTag.load();
    await lookupStarted;
    // When the reference is loaded again, without another rename
    const second = c.nameTag.load();
    finishAnn();
    await Promise.all([first, second]);
    // Then it only looked up the tag once
    expect(c.transientFields.nameTagCalcInvoked).toBe(1);
  });

  it("keeps the recalculated target when an older load of the stored target finishes later", async () => {
    // Given a critic that points to their name's tag
    await insertTag({ name: "c1" });
    await insertCritic({ name: "c1", name_tag_id: 1 });
    const em = newEntityManager();
    const c = await em.load(Critic, "c:1");
    // And the new name's tag is already in memory, so finding it is faster than loading the stored tag
    newTag(em, { name: "c2" });
    // And the stored tag is still loading
    const stored = c.nameTag.load();
    // When we rename the critic, and load the new name's tag
    c.name = "c2";
    await Promise.all([stored, c.nameTag.load()]);
    // Then the critic keeps the new name's tag
    expect(await c.nameTag.load()).toMatchEntity({ name: "c2" });
  });
});

/** Loads a critic renamed to "Ann", whose lookup of the tag for "Ann" waits until the test calls `finishAnn`. */
async function loadCriticWithPendingAnnLookup(): Promise<{
  em: EntityManager;
  c: Critic;
  /** Resolves once the lookup for "Ann" has read the critic's name. */
  lookupStarted: Promise<void>;
  finishAnn: () => void;
}> {
  await insertTag({ name: "c1" });
  await insertCritic({ name: "c1", name_tag_id: 1 });
  const em = newEntityManager();
  const c = await em.load(Critic, "c:1");
  c.name = "Ann";
  const started = new Deferred<void>();
  const finish = new Deferred<void>();
  c.transientFields.beforeNameTagLookup = (name) => {
    if (name !== "Ann") return undefined;
    started.resolve();
    return finish.promise;
  };
  return { em, c, lookupStarted: started.promise, finishAnn: () => finish.resolve() };
}

/** Returns the name of each critic's tag, as stored in the database. */
async function selectNameTags(): Promise<string[]> {
  const [critics, tags] = await Promise.all([select("critics"), select("tags")]);
  return critics.map((c) => tags.find((t) => t.id === c.name_tag_id)?.name);
}
