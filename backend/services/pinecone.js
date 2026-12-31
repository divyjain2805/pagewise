import { randomUUID } from "node:crypto";
import { Pinecone } from "@pinecone-database/pinecone";

const SHARED_NAMESPACE = "pagewise-shared";

let client;
let index;
let replacementQueue = Promise.resolve();

const getPineconeClient = () => {
  if (client) {
    return client;
  }

  const apiKey = process.env.PINECONE_API_KEY;

  if (!apiKey) {
    throw new Error(
      "PINECONE_API_KEY is not configured"
    );
  }

  client = new Pinecone({ apiKey });
  return client;
};

export const getPineconeIndex = () => {
  if (index) {
    return index;
  }

  const indexName =
    process.env.PINECONE_INDEX_NAME;

  if (!indexName) {
    throw new Error(
      "PINECONE_INDEX_NAME is not configured"
    );
  }

  index = getPineconeClient().index({
    name: indexName,
    namespace: SHARED_NAMESPACE
  });
  return index;
};

// Store only the active version in a separate control namespace.
const CONTROL = "pagewise-control";
const activeNamespace = async () => {
  const { records } = await getPineconeIndex().fetch({ namespace: CONTROL, ids: ["active"] });
  return records.active?.metadata?.version ?? SHARED_NAMESPACE;
};

export const searchChunks = async (queryEmbedding) => {
  const index = getPineconeIndex();
  const results =
    await index.query({
      namespace: await activeNamespace(),
      vector: queryEmbedding,
      topK: 3,
      includeMetadata: true
    });

  return results.matches;
};

export const getCurrentDocumentStatus = async () => {
  const namespace = await activeNamespace();
  const stats = await getPineconeIndex().describeIndexStats();
  const vectorCount = stats.namespaces?.[namespace]?.recordCount ?? 0;

  return {
    hasDocument: vectorCount > 0,
    vectorCount
  };
};

export const replaceCurrentDocument = (records) => {
  const replacement = replacementQueue.then(async () => {
    if (!records.length) {
      throw new Error("Cannot replace the current PDF with no vector records");
    }

    const currentIndex = getPineconeIndex();
    const namespace = "pagewise-" + randomUUID();
    // Never mutate the active document while preparing a replacement.
    for (let offset = 0; offset < records.length; offset += 50) {
      await currentIndex.upsert({ namespace, records: records.slice(offset, offset + 50) });
    }

    // Pinecone is eventually consistent. Publish only after all chunks appear.
    for (let attempt = 0; attempt < 20; attempt++) {
      const stats = await currentIndex.describeIndexStats();
      if (stats.namespaces?.[namespace]?.recordCount === records.length) {
        await currentIndex.upsert({
          namespace: CONTROL,
          records: [{ id: "active", values: records[0].values, metadata: { version: namespace } }]
        });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw new Error("New PDF did not finish indexing; previous PDF retained");
  });

  replacementQueue = replacement.then(
    () => undefined,
    () => undefined
  );
  return replacement;
};