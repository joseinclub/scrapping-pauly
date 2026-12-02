/**
 * Keeps each store product's photos in step with its source's, by identity, deleting only images
 * the app uploaded and recorded. Every sync adds the source images the store lacks, deletes the
 * recorded images whose source image is gone, and puts the recorded images in source order.
 * Images the merchant uploaded or replaced and videos are never deleted or moved, and a source
 * image the merchant deleted or replaced is never added again.
 *
 * Identity: every source image has a stable key (`shopify:<image id>`, `woo:<image id>`,
 * `ps:<image id>`), and the app-owned product metafield `$app:source_media` (json) records, in
 * source order, which store media holds which key: `[{ key, mediaId, stem }]`. `stem` is the
 * media's file name (`fileStem`) when the app first saw it; `mediaId: null` marks a source image
 * the merchant deleted or replaced, or, with `excluded`, one never imported (see Branded below).
 * A media is the app's only while the map links it; it is deleted only when its key leaves the
 * source or its source image is branded. A product whose source lists no image is not touched.
 *
 * WHY nothing is deleted by alt, by file name or as "unmatched" (incident 2026-11-26): the
 * merchant's photos also carry the product title as alt, and a merchant may re-upload an edited
 * supplier photo under its file name; those rules deleted merchant photos in the Bacoa stores and
 * in Pitbull. The map is the only record that the app uploaded an image.
 *
 * Merchant changes stay (owner, 2026-11-26): a linked media that is no longer in the store was
 * deleted by the merchant, and one whose file name differs from the recorded stem was replaced by
 * the merchant; either way its key stays with `mediaId: null`, so the image is not added again,
 * and a replaced media becomes the merchant's. A link without a stem (maps written before) gets the
 * current file name recorded as its baseline. A `null` key is dropped once the source drops it.
 *
 * No map yet (never reconciled): a source image is linked to a store image with its file name
 * (Shopify keeps the uploaded file's name, adding `_<uuid>` when it is taken) only when that image
 * was created within 2 minutes of the product, i.e. uploaded by the app with the product. Every
 * other image is the merchant's. Source images not linked are added; nothing is deleted but the
 * linked images whose source image is branded.
 *
 * Branded source images (the caller flags `branded` the supplier photos carrying its logo, banner
 * or frame) are never added. A media of the app's (linked in the map, or linked on bootstrap)
 * whose source image is branded is deleted; either way the key is recorded with `mediaId: null`
 * and `excluded: "branded"`. WHY excluded for good, even once the flag disappears: the flags come
 * from heuristics, and a key that flipped near their threshold would be added and deleted run after
 * run; a merchant who wants that photo uploads it by hand, and it is the merchant's. A key the
 * merchant removed keeps that record (and `removedAt`), flagged or not.
 *
 * Waiting: while an image outside the map is still being uploaded or processed it has no URL yet,
 * so it can be neither linked nor told apart from a merchant upload; the product is left untouched
 * until the next run.
 *
 * Limits: an image the app added is recorded without a stem and gets it on the next run, once
 * Shopify gives it a URL; a file replaced under the same name is not noticed. If the map cannot be
 * written after an add (nor by the caller's bulk write), the next run adds the image again: a
 * duplicate, never a deletion.
 *
 * Order: the recorded images take, in source order, the positions they already hold; the
 * merchant's images and the videos keep theirs and are never named in a move. New images are
 * appended by Shopify.
 *
 * Cost: the media (ids, URLs, dates, status) and the map are read inside the app's existing
 * product fetch (`SOURCE_MEDIA_FIELDS`), so a run with nothing to change adds no request; writes
 * only where something differs, one product at a time, capped per run in number and time
 * (products without any image first), with backoff when Shopify throttles. A product whose media
 * changed gets its map written right after (one metafieldsSet), so an image the app added is
 * always recorded; the maps that change without any media change are returned to the caller, which
 * writes them in the bulk metafieldsSet it already runs. Images are added by URL, never downloaded.
 *
 * WHY productUpdate(media), productDeleteMedia and productReorderMedia, deprecated in 2025-07:
 * their replacements (fileCreate / fileUpdate) need the write_files scope, which the app does
 * not have. They are not bulk mutations, and an added image's id is needed in the same run to
 * order it and record it.
 *
 * No imports: the plan is pure and the run only talks to the `admin` it is given, so
 * `node --test` and the QA harness load this file as is.
 */

export const SOURCE_MEDIA_NAMESPACE = "$app";
export const SOURCE_MEDIA_KEY = "source_media";

// WHY caps: the first runs add and delete thousands of images (Pitbull alone ~2,500); each
// product costs a few mutations and the hourly sync is already long. Products past either cap
// are done on the next runs.
export const MEDIA_WRITES_PER_RUN = 50;
export const MEDIA_WRITE_BUDGET_MS = 75_000;

// WHY 50: the store's products hold at most 20 media (2026-11-25); a product with more is
// reported, not reconciled, and the page of 250 products stays far below the query cost limit.
const MEDIA_PER_PRODUCT = 50;

// WHY 2 minutes: every image the app uploaded with a Bacoa product was created at most 60 s after
// it, the merchant's came later (2026-11-26). Checked both ways, so an older file attached from
// the store's library is not taken for one.
const CREATED_WITH_PRODUCT_MS = 120_000;

/**
 * Add to the product node of the app's existing product fetch; read it with `storeMediaState`.
 * The product's `createdAt` is aliased so it never clashes with a field the fetch already reads.
 */
export const SOURCE_MEDIA_FIELDS = `
  sourceMediaProductCreatedAt: createdAt
  sourceMedia: metafield(namespace: "${SOURCE_MEDIA_NAMESPACE}", key: "${SOURCE_MEDIA_KEY}") { value }
  media(first: ${MEDIA_PER_PRODUCT}) {
    pageInfo { hasNextPage }
    nodes { id mediaContentType alt status ... on MediaImage { createdAt image { url } } }
  }
`;

export interface SourceImage {
  key: string;
  url: string;
  /** Carries the supplier's brand (logo, banner, frame): never added to the store. */
  branded?: boolean;
}

export interface StoreMedia {
  id: string;
  /** mediaContentType: IMAGE, VIDEO, EXTERNAL_VIDEO, MODEL_3D. Only IMAGE is ever touched. */
  type: string;
  url: string | null;
  alt: string | null;
  /** MediaStatus: UPLOADED, PROCESSING, READY, FAILED. */
  status?: string | null;
  /** When Shopify created the image (ISO 8601). */
  createdAt?: string | null;
}

export interface SourceMediaLink {
  key: string;
  /** The store media holding the source image; null once the merchant deleted or replaced it. */
  mediaId: string | null;
  /** `fileStem` of the media when the app added or linked it; another stem later means a replaced file. */
  stem?: string;
  /** With `mediaId: null`: when a run first noticed the merchant had deleted or replaced it (ISO 8601). */
  removedAt?: string;
  /** With `mediaId: null`: the source image carries the supplier's brand and is never imported. */
  excluded?: "branded";
}

/** A link to a media the app uploaded and still owns. */
type OwnedLink = SourceMediaLink & { mediaId: string };

type ImageWithUrl = StoreMedia & { url: string };

export interface SourceMediaPlanOptions {
  /** When Shopify created the product (ISO 8601); without it nothing is linked by file name. */
  productCreatedAt?: string | null;
}

const UUID_SUFFIX = /_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A file's name without folder, query or extension, lowercased: what Shopify keeps of it. */
export function fileStem(url: string) {
  const raw = url.split("?")[0].split("/").pop() ?? "";
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // A stray "%" in a file name: compare it as it is.
  }
  name = name.toLowerCase();
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

// WHY the suffix is dropped on both sides: a supplier file served by Shopify already ends in
// `_<uuid>`, and when the app uploads it Shopify replaces that suffix with a new one (seen live on
// TML, 2026-11-30); comparing only the store side never matched and duplicated every photo.
function findByFileName(url: string, candidates: ImageWithUrl[]) {
  const stem = fileStem(url);
  const stems = candidates.map((media) => fileStem(media.url));
  const exact = stems.findIndex((s) => s === stem);
  const base = stem.replace(UUID_SUFFIX, "");
  const index = exact !== -1 ? exact : stems.findIndex((s) => s.replace(UUID_SUFFIX, "") === base);
  return index === -1 ? undefined : candidates[index];
}

function createdWithProduct(item: StoreMedia, productCreatedAt: string | null | undefined) {
  const product = Date.parse(productCreatedAt ?? "");
  const created = Date.parse(item.createdAt ?? "");
  return Number.isFinite(product) && Number.isFinite(created) && Math.abs(created - product) <= CREATED_WITH_PRODUCT_MS;
}

/**
 * What one product needs: `keep` (the app's images that stay, in source order), `add` (in source
 * order), `remove` (the app's images whose source image is gone or branded, in store order, with
 * their links in `dropped`), `withheld` (source keys the merchant deleted or replaced: kept in the
 * map, never added) and `excluded` (source keys branded: kept in the map, never added); `released`
 * names the keys withheld for the first time. `waiting` when an image outside the map is still
 * being processed and nothing should be done yet. `links` is the product's map, or null when it
 * has never been reconciled.
 */
export function planSourceMedia(
  source: SourceImage[],
  media: StoreMedia[],
  links: SourceMediaLink[] | null,
  options: SourceMediaPlanOptions = {},
) {
  const images = media.filter((item) => item.type === "IMAGE");
  const imageById = new Map(images.map((item) => [item.id, item]));
  const sourceKeys = new Set(source.map(({ key }) => key));

  const owned = new Map<string, OwnedLink>();
  const ownedIds = new Set<string>();
  const withheldKeys = new Set<string>();
  const releasedKeys = new Set<string>();
  const excludedKeys = new Set<string>();
  const mappedKeys = new Set<string>();
  for (const link of links ?? []) {
    if (mappedKeys.has(link.key) || (link.mediaId !== null && ownedIds.has(link.mediaId))) continue;
    mappedKeys.add(link.key);

    if (link.mediaId === null && link.excluded === "branded") {
      excludedKeys.add(link.key);
      continue;
    }
    const item = link.mediaId === null ? undefined : imageById.get(link.mediaId);
    const stem = item?.url ? fileStem(item.url) : undefined;
    if (!item || (link.stem && stem && stem !== link.stem)) {
      withheldKeys.add(link.key);
      if (link.mediaId !== null) releasedKeys.add(link.key);
      continue;
    }
    ownedIds.add(item.id);
    const recorded = link.stem ?? stem;
    owned.set(link.key, recorded ? { key: link.key, mediaId: item.id, stem: recorded } : { key: link.key, mediaId: item.id });
  }

  // A FAILED image never gets a URL, so it is not waited for.
  if (images.some((item) => !item.url && item.status !== "FAILED" && !ownedIds.has(item.id))) {
    return {
      keep: [] as OwnedLink[],
      add: [] as SourceImage[],
      remove: [] as string[],
      dropped: [] as OwnedLink[],
      withheld: [] as string[],
      released: [] as string[],
      excluded: [] as string[],
      waiting: true,
    };
  }

  const adoptable =
    links === null
      ? images.filter((item): item is ImageWithUrl => Boolean(item.url) && createdWithProduct(item, options.productCreatedAt))
      : [];
  const used = new Set<string>();
  const seenKeys = new Set<string>();
  const keep: OwnedLink[] = [];
  const add: SourceImage[] = [];
  const withheld: string[] = [];
  const excluded: string[] = [];
  const dropped = [...owned.values()].filter(({ key }) => !sourceKeys.has(key));
  for (const image of source) {
    if (seenKeys.has(image.key)) continue;
    seenKeys.add(image.key);

    if (withheldKeys.has(image.key)) {
      withheld.push(image.key);
      continue;
    }
    if (excludedKeys.has(image.key)) {
      excluded.push(image.key);
      continue;
    }
    let linked = owned.get(image.key);
    if (!linked) {
      const found = findByFileName(image.url, adoptable.filter(({ id }) => !used.has(id)));
      if (found) {
        used.add(found.id);
        linked = { key: image.key, mediaId: found.id, stem: fileStem(found.url) };
      }
    }
    if (image.branded) {
      if (linked) dropped.push(linked);
      excluded.push(image.key);
    } else if (linked) {
      keep.push(linked);
    } else {
      add.push(image);
    }
  }

  const droppedIds = new Set(dropped.map(({ mediaId }) => mediaId));
  const remove = images.filter(({ id }) => droppedIds.has(id)).map(({ id }) => id);
  const released = withheld.filter((key) => releasedKeys.has(key));

  return { keep, add, remove, dropped, withheld, released, excluded, waiting: false };
}

type SourceMediaPlan = ReturnType<typeof planSourceMedia>;

/** The product's map once its plan is applied, in source order; `added` holds the new media ids by key. */
function planLinks(source: SourceImage[], plan: SourceMediaPlan, added: Map<string, string>, previous: SourceMediaLink[] | null) {
  const kept = new Map(plan.keep.map((link) => [link.key, link]));
  const withheld = new Set(plan.withheld);
  const excluded = new Set(plan.excluded);
  // WHY removedAt: the evidence of when the merchant's removal was first seen; kept as first written.
  const removedAt = new Map((previous ?? []).flatMap((link) => (link.mediaId === null && link.removedAt ? [[link.key, link.removedAt]] : [])));
  const now = new Date().toISOString();
  const seen = new Set<string>();
  return source.flatMap(({ key }): SourceMediaLink[] => {
    if (seen.has(key)) return [];
    seen.add(key);
    const link = kept.get(key);
    if (link) return [link];
    if (withheld.has(key)) return [{ key, mediaId: null, removedAt: removedAt.get(key) ?? now }];
    if (excluded.has(key)) return [{ key, mediaId: null, excluded: "branded" }];
    const mediaId = added.get(key);
    return mediaId ? [{ key, mediaId }] : [];
  });
}

/**
 * The productReorderMedia moves that put `sourceIds` in that order on the positions they hold
 * in `current`, leaving every other media where it is. Only ids in `sourceIds` are ever moved:
 * when another media sits where it must end up, the source media in the way is moved on to its
 * own position instead. Applied one after the other, as Shopify does. Empty when already in order.
 */
export function sourceOrderMoves(current: string[], sourceIds: string[]) {
  const wanted = new Set(sourceIds);
  const queue = sourceIds.filter((id) => current.includes(id));
  const desired = current.map((id) => (wanted.has(id) ? (queue.shift() as string) : id));

  const working = [...current];
  const moves: Array<{ id: string; newPosition: string }> = [];
  const moveTo = (id: string, position: number) => {
    working.splice(working.indexOf(id), 1);
    working.splice(position, 0, id);
    moves.push({ id, newPosition: String(position) });
  };
  desired.forEach((id, position) => {
    while (working[position] !== id) {
      if (wanted.has(id)) moveTo(id, position);
      else moveTo(working[position], desired.indexOf(working[position]));
    }
  });
  return moves;
}

interface ShopifyAdmin {
  graphql: (query: string, options?: any) => Promise<Response>;
}

/** What `storeMediaState` reads from a product node fetched with `SOURCE_MEDIA_FIELDS`. */
export interface StoreMediaState {
  media: StoreMedia[];
  links: SourceMediaLink[] | null;
  /** When Shopify created the product (ISO 8601). */
  productCreatedAt: string | null;
  /** More media than `SOURCE_MEDIA_FIELDS` reads: the product is reported, not reconciled. */
  truncated: boolean;
}

export interface SourceMediaProduct extends StoreMediaState {
  productId: string;
  ref: string;
  images: SourceImage[];
  /** The alt the app gives the images it uploads (the product title). */
  appAlt: string;
  /** Product status; an ACTIVE (published) product's media are never touched. */
  status?: string | null;
}

export interface SourceMediaOptions {
  maxMediaWrites?: number;
  writeBudgetMs?: number;
}

/** A map to write, shaped as the app's bulk metafieldsSet entries. */
export interface SourceMediaMetafield {
  ownerId: string;
  namespace: string;
  key: string;
  type: string;
  value: string;
}

const THROTTLE_TRIES = 5;
const THROTTLE_WAIT_MS = 2_000;
// Keep this much of the cost bucket free for the rest of the sync.
const COST_RESERVE = 300;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isThrottled(detail: unknown) {
  const text = detail instanceof Error ? `${detail.message} ${JSON.stringify((detail as any).body ?? "")}` : JSON.stringify(detail);
  return /THROTTLED|Throttled/.test(text ?? "");
}

async function graphqlData(admin: ShopifyAdmin, query: string, variables: Record<string, unknown>) {
  for (let attempt = 1; ; attempt++) {
    let body: any;
    try {
      const response = await admin.graphql(query, { variables });
      body = await response.json();
    } catch (error) {
      if (attempt < THROTTLE_TRIES && isThrottled(error)) {
        await sleep(THROTTLE_WAIT_MS * attempt);
        continue;
      }
      throw error;
    }
    if (body.errors) {
      if (attempt < THROTTLE_TRIES && isThrottled(body.errors)) {
        await sleep(THROTTLE_WAIT_MS * attempt);
        continue;
      }
      throw new Error(`GraphQL errors: ${JSON.stringify(body.errors).slice(0, 300)}`);
    }
    const bucket = body.extensions?.cost?.throttleStatus;
    if (bucket && bucket.currentlyAvailable < COST_RESERVE && bucket.restoreRate > 0) {
      await sleep(((COST_RESERVE - bucket.currentlyAvailable) / bucket.restoreRate) * 1000);
    }
    return body.data;
  }
}

/** Reads `[{ key, mediaId, stem? }]`, `mediaId` null included; maps written before carry no stem. */
function parseLinks(value: string | null | undefined) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    return parsed.flatMap((link): SourceMediaLink[] => {
      if (typeof link?.key !== "string") return [];
      if (link.mediaId === null) {
        if (link.excluded === "branded") return [{ key: link.key, mediaId: null, excluded: "branded" }];
        return [typeof link.removedAt === "string" ? { key: link.key, mediaId: null, removedAt: link.removedAt } : { key: link.key, mediaId: null }];
      }
      if (typeof link.mediaId !== "string") return [];
      return [typeof link.stem === "string" ? { key: link.key, mediaId: link.mediaId, stem: link.stem } : { key: link.key, mediaId: link.mediaId }];
    });
  } catch {
    return null;
  }
}

function sameLinks(a: SourceMediaLink[] | null, b: SourceMediaLink[]) {
  return (
    a !== null &&
    a.length === b.length &&
    a.every(
      (link, i) =>
        link.key === b[i].key &&
        link.mediaId === b[i].mediaId &&
        link.stem === b[i].stem &&
        link.removedAt === b[i].removedAt &&
        link.excluded === b[i].excluded,
    )
  );
}

/** The media and map of a product node fetched with `SOURCE_MEDIA_FIELDS`. */
export function storeMediaState(node: any): StoreMediaState {
  return {
    media: (node?.media?.nodes ?? []).map((item: any) => ({
      id: item.id,
      type: item.mediaContentType,
      url: item.image?.url ?? null,
      alt: item.alt ?? null,
      status: item.status ?? null,
      createdAt: item.createdAt ?? null,
    })),
    links: parseLinks(node?.sourceMedia?.value),
    productCreatedAt: node?.sourceMediaProductCreatedAt ?? null,
    truncated: Boolean(node?.media?.pageInfo?.hasNextPage),
  };
}

function mapMetafield(productId: string, links: SourceMediaLink[]): SourceMediaMetafield {
  return { ownerId: productId, namespace: SOURCE_MEDIA_NAMESPACE, key: SOURCE_MEDIA_KEY, type: "json", value: JSON.stringify(links) };
}

/** Appends the images by URL (Shopify adds them at the end, in this order); returns the media ids after. */
async function addImages(admin: ShopifyAdmin, productId: string, images: SourceImage[], alt: string) {
  const data = await graphqlData(
    admin,
    `#graphql
      mutation addSourceImages($product: ProductUpdateInput!, $media: [CreateMediaInput!]) {
        productUpdate(product: $product, media: $media) {
          product { id media(first: 250) { nodes { id } } }
          userErrors { field message }
        }
      }`,
    {
      product: { id: productId },
      media: images.map(({ url }) => ({ originalSource: url, mediaContentType: "IMAGE", alt })),
    },
  );
  const errors = data?.productUpdate?.userErrors ?? [];
  const nodes: Array<{ id: string }> | undefined = data?.productUpdate?.product?.media?.nodes;
  if (errors.length > 0 || !nodes) throw new Error(`productUpdate media: ${JSON.stringify(errors).slice(0, 300)}`);
  return nodes.map(({ id }) => id);
}

async function deleteMedia(admin: ShopifyAdmin, productId: string, mediaIds: string[]) {
  const data = await graphqlData(
    admin,
    `#graphql
      mutation removeSourceImages($productId: ID!, $mediaIds: [ID!]!) {
        productDeleteMedia(productId: $productId, mediaIds: $mediaIds) {
          deletedMediaIds
          mediaUserErrors { field message }
        }
      }`,
    { productId, mediaIds },
  );
  const errors = data?.productDeleteMedia?.mediaUserErrors ?? [];
  const deleted: string[] = data?.productDeleteMedia?.deletedMediaIds ?? [];
  if (errors.length > 0 || deleted.length !== mediaIds.length) {
    throw new Error(`productDeleteMedia: deleted ${deleted.length}/${mediaIds.length} ${JSON.stringify(errors).slice(0, 300)}`);
  }
}

async function reorderMedia(admin: ShopifyAdmin, productId: string, moves: Array<{ id: string; newPosition: string }>) {
  const data = await graphqlData(
    admin,
    `#graphql
      mutation orderSourceImages($id: ID!, $moves: [MoveInput!]!) {
        productReorderMedia(id: $id, moves: $moves) {
          mediaUserErrors { field message }
        }
      }`,
    { id: productId, moves },
  );
  const errors = data?.productReorderMedia?.mediaUserErrors ?? [];
  if (errors.length > 0) throw new Error(`productReorderMedia: ${JSON.stringify(errors).slice(0, 300)}`);
}

async function saveLinks(admin: ShopifyAdmin, productId: string, links: SourceMediaLink[]) {
  const data = await graphqlData(
    admin,
    `#graphql
      mutation saveSourceMediaMap($metafields: [MetafieldsSetInput!]!) {
        metafieldsSet(metafields: $metafields) {
          userErrors { field message code }
        }
      }`,
    { metafields: [mapMetafield(productId, links)] },
  );
  const result = data?.metafieldsSet;
  if (!result || result.userErrors.length > 0) {
    throw new Error(`metafieldsSet ${SOURCE_MEDIA_KEY}: ${JSON.stringify(result?.userErrors ?? []).slice(0, 300)}`);
  }
}

/**
 * Adds before it deletes, so a replaced photo never leaves the product without images. Stops at
 * the first failed write and returns it in `error`, with the map of what was done until then.
 */
async function applyPlan(admin: ShopifyAdmin, product: SourceMediaProduct, plan: SourceMediaPlan, currentIds: string[]) {
  const added = new Map<string, string>();
  let ids = currentIds;
  let removed = false;
  let reordered = false;
  let writes = 0;
  let error: unknown = null;

  try {
    if (plan.add.length > 0) {
      const before = new Set(ids);
      ids = await addImages(admin, product.productId, plan.add, product.appAlt);
      writes++;
      const fresh = ids.filter((id) => !before.has(id));
      if (fresh.length !== plan.add.length) {
        throw new Error(`productUpdate added ${fresh.length} images, expected ${plan.add.length}`);
      }
      plan.add.forEach(({ key }, i) => added.set(key, fresh[i]));
    }

    if (plan.remove.length > 0) {
      await deleteMedia(admin, product.productId, plan.remove);
      writes++;
      removed = true;
      ids = ids.filter((id) => !plan.remove.includes(id));
    }

    const order = planLinks(product.images, plan, added, product.links).flatMap(({ mediaId }) => (mediaId ? [mediaId] : []));
    const moves = sourceOrderMoves(ids, order);
    if (moves.length > 0) {
      await reorderMedia(admin, product.productId, moves);
      writes++;
      reordered = true;
    }
  } catch (caught) {
    error = caught;
  }

  // WHY the links of images still to delete stay until their delete succeeds (in place of a
  // branded key's exclusion): out of the map, an image the app uploaded would pass for the
  // merchant's and never be deleted.
  const toDelete = removed ? [] : plan.dropped;
  const pendingKeys = new Set(toDelete.map(({ key }) => key));
  const links = [...planLinks(product.images, plan, added, product.links).filter(({ key }) => !pendingKeys.has(key)), ...toDelete];
  return { links, mediaChanged: added.size > 0 || removed, reordered, writes, error };
}

/**
 * Reconciles the photos of the given store products with their source images. A product whose
 * media changed gets its map written right away; the maps that changed without any media change
 * are returned (`metafields`) for the caller's bulk write, with a summary. One product's failure
 * does not stop the others; a product whose map could not be written after its media changed is
 * reported as failed and its map is returned too, as a second try in the bulk write.
 */
export async function syncSourceMedia(admin: ShopifyAdmin, products: SourceMediaProduct[], options: SourceMediaOptions = {}) {
  const maxMediaWrites = options.maxMediaWrites ?? MEDIA_WRITES_PER_RUN;
  const deadline = Date.now() + (options.writeBudgetMs ?? MEDIA_WRITE_BUDGET_MS);
  const summary = {
    products: products.length,
    noSourceImages: 0,
    unchanged: 0,
    linked: 0,
    changed: 0,
    added: 0,
    removed: 0,
    reordered: 0,
    /** Source images whose media the merchant deleted or replaced, noticed in this run. */
    released: 0,
    /** Source images not added because the merchant deleted or replaced them. */
    skippedRemoved: 0,
    /** Source images not added (and the app's copy deleted) because they carry the supplier's brand. */
    excludedBranded: 0,
    /** ACTIVE products: their photos are the merchant's to curate, so they are left as they are. */
    frozen: 0,
    deferred: 0,
    waiting: 0,
    failed: 0,
    writes: 0,
    failures: [] as string[],
  };
  const metafields: SourceMediaMetafield[] = [];
  const fail = (product: SourceMediaProduct, error: unknown) => {
    summary.failed++;
    summary.failures.push(`${product.ref} (${product.productId}): ${error instanceof Error ? error.message : error}`);
  };
  const record = (product: SourceMediaProduct, links: SourceMediaLink[]) => metafields.push(mapMetafield(product.productId, links));
  const countWithheld = (plan: SourceMediaPlan) => {
    summary.released += plan.released.length;
    summary.skippedRemoved += plan.withheld.length;
    summary.excludedBranded += plan.excluded.length;
  };

  const pending: Array<{ product: SourceMediaProduct; plan: SourceMediaPlan; currentIds: string[] }> = [];
  for (const product of products) {
    // WHY: once published, the merchant curates the photos by hand (supplier covers removed,
    // edited shots); the owner's rule (José, 2026-11-30) is that the sync never touches them then.
    // Prices and inventory keep syncing elsewhere; only drafts follow the supplier's photos.
    if (product.status === "ACTIVE") {
      summary.frozen++;
      continue;
    }
    if (product.images.length === 0) {
      summary.noSourceImages++;
      continue;
    }
    if (product.truncated) {
      fail(product, new Error(`more than ${MEDIA_PER_PRODUCT} media, not reconciled`));
      continue;
    }

    const plan = planSourceMedia(product.images, product.media, product.links, { productCreatedAt: product.productCreatedAt });
    if (plan.waiting) {
      summary.waiting++;
      continue;
    }
    const currentIds = product.media.map(({ id }) => id);
    const changesMedia =
      plan.add.length > 0 ||
      plan.remove.length > 0 ||
      sourceOrderMoves(currentIds, plan.keep.map(({ mediaId }) => mediaId)).length > 0;

    if (!changesMedia) {
      const links = planLinks(product.images, plan, new Map(), product.links);
      if (sameLinks(product.links, links)) {
        summary.unchanged++;
      } else {
        summary.linked++;
        record(product, links);
      }
      countWithheld(plan);
      continue;
    }
    pending.push({ product, plan, currentIds });
  }

  // WHY products without any image first: they are the ones the shop shows with no photo, so the
  // per-run cap never leaves them waiting behind products that only need an extra image.
  const hasImage = ({ product }: (typeof pending)[number]) => product.media.some(({ type }) => type === "IMAGE");
  const ordered = [...pending.filter((entry) => !hasImage(entry)), ...pending.filter(hasImage)];

  let changedProducts = 0;
  for (const { product, plan, currentIds } of ordered) {
    if (changedProducts >= maxMediaWrites || Date.now() >= deadline) {
      summary.deferred++;
      continue;
    }
    changedProducts++;

    const done = await applyPlan(admin, product, plan, currentIds);
    summary.writes += done.writes;
    let error = done.error;
    // WHY written here and not in the caller's bulk write: the map is the only record of the
    // images the app added, and an image left out of it would be uploaded again on the next run.
    if ((done.mediaChanged || !error) && !sameLinks(product.links, done.links)) {
      try {
        await saveLinks(admin, product.productId, done.links);
        summary.writes++;
      } catch (caught) {
        record(product, done.links);
        error ??= caught;
      }
    }
    if (error) {
      fail(product, error);
      continue;
    }
    summary.changed++;
    summary.added += plan.add.length;
    summary.removed += plan.remove.length;
    if (done.reordered) summary.reordered++;
    countWithheld(plan);
  }

  return { summary, metafields };
}

/** The `images` SyncLog row of a run (status, counts, first failures), or null when nothing happened. */
export function sourceMediaLogRow(summary: Awaited<ReturnType<typeof syncSourceMedia>>["summary"]) {
  if (summary.changed + summary.linked + summary.deferred + summary.waiting + summary.failed === 0) return null;

  const counts =
    `changed ${summary.changed} (+${summary.added} -${summary.removed}, ${summary.reordered} reordered), ` +
    `linked ${summary.linked}, unchanged ${summary.unchanged}, deferred ${summary.deferred}, ` +
    `released ${summary.released}, not re-added ${summary.skippedRemoved}, branded not imported ${summary.excludedBranded}, ` +
    `active left as is ${summary.frozen}, ` +
    `waiting for processing ${summary.waiting}, no source images ${summary.noSourceImages}, failed ${summary.failed}`;
  const done = summary.changed + summary.linked;
  const status: "completed" | "partial" | "failed" = summary.failed === 0 ? "completed" : done > 0 ? "partial" : "failed";
  return {
    status,
    processed: done,
    errors: summary.failed,
    message: summary.failures.length > 0 ? `${counts}; ${summary.failures.slice(0, 10).join("; ")}` : counts,
  };
}
