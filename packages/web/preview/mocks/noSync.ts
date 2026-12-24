// useSyncCollection stand-in for the tracker-fields preview: the page paints from the store, which the entry seeds.
export const useSyncCollection = () => ({ ready: true, error: undefined });
export const entityIdArgs = (field: string, id: string | undefined) => (id ? { [field]: id } : "skip");
export const applyCollectionFeed = () => {};
