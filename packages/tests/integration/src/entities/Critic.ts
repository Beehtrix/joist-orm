import { Property, ReactiveReference, hasAsyncReactiveReference, hasReactiveProperty } from "joist-orm";

import { CriticCodegen, PublisherGroup, Tag, criticConfig as config } from "./entities";

export class Critic extends CriticCodegen {
  public transientFields = {
    // For testing how often the nameTag AsyncReactiveReference reruns its lambda
    nameTagCalcInvoked: 0,
    // Lets a test pause the nameTag lookup, i.e. to rename the critic before the lookup finishes
    beforeNameTagLookup: undefined as ((name: string) => Promise<void> | undefined) | undefined,
  };

  // For testing returning Reacted<...> from hasReactiveProperty
  readonly filteredGroup: Property<Critic, PublisherGroup | undefined> = hasReactiveProperty(
    "group",
    (c) => c.group.get,
  );

  // For testing an AsyncReactiveReference that finds or creates its target entity
  readonly nameTag: ReactiveReference<Critic, Tag, undefined> = hasAsyncReactiveReference("name", {}, async (c) => {
    const { name } = c;
    c.transientFields.nameTagCalcInvoked++;
    await c.transientFields.beforeNameTagLookup?.(name);
    return c.em.findOrCreate(Tag, { name });
  });
}

/** For testing walking through subtype relations. */
config.addRule({ favoriteLargePublisher: "images" }, () => {});
