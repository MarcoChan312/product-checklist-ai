import { useState } from "react";
import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { useFetcher } from "react-router";

import { APP_NAME, getBackendProdBaseUrl } from "../lib/ai-gateway.server";
import { authenticate } from "../shopify.server";

type Severity = "low" | "medium" | "high";

type ProductCategory = {
  name: string;
  fullName: string;
};

type ProductImage = {
  url: string;
  altText: string | null;
};

type ProductMetafield = {
  namespace: string;
  key: string;
  value: string;
  type: string;
};

type ProductSnapshot = {
  id: string;
  title: string;
  handle: string;
  descriptionHtml: string;
  tags: string[];
  productType: string;
  vendor: string;
  category: ProductCategory | null;
  seo: {
    title: string;
    description: string;
  };
  featuredImage: ProductImage | null;
  images: ProductImage[];
  metafields: ProductMetafield[];
};

type ChecklistItem = {
  key: string;
  label: string;
  passed: boolean;
  severity: Severity;
  message: string;
};

type Summary = {
  total: number;
  passed: number;
  missing: number;
  riskLevel: Severity;
};

type ActionData = {
  error?: string;
  product?: ProductSnapshot | null;
  checklist?: ChecklistItem[];
  summary?: Summary | null;
  aiSuggestionsAvailable?: boolean;
  aiSuggestions?: unknown;
  aiError?: string | null;
};

type GraphQLErrorLike = {
  message?: string;
};

type AiGatewayResponse = {
  ok?: boolean;
  output?: unknown;
  error?: unknown;
};

type GraphQLProductNode = {
  id: string;
  title?: string | null;
  handle?: string | null;
  descriptionHtml?: string | null;
  tags?: string[] | null;
  productType?: string | null;
  vendor?: string | null;
  category?: {
    name?: string | null;
    fullName?: string | null;
  } | null;
  seo?: {
    title?: string | null;
    description?: string | null;
  } | null;
  featuredImage?: {
    url?: string | null;
    altText?: string | null;
  } | null;
  images?: {
    nodes?: Array<{
      url?: string | null;
      altText?: string | null;
    } | null> | null;
  } | null;
  metafields?: {
    nodes?: Array<{
      namespace?: string | null;
      key?: string | null;
      value?: string | null;
      type?: string | null;
    } | null> | null;
  } | null;
};

type ProductLookup =
  | { kind: "gid"; value: string }
  | { kind: "handle"; value: string };

type AdminClient = {
  graphql(
    query: string,
    options?: {
      variables?: Record<string, unknown>;
    },
  ): Promise<Response>;
};

const PASS_ICON = String.fromCharCode(0x2705);
const WARN_ICON = String.fromCharCode(0x26a0);
const FAIL_ICON = String.fromCharCode(0x274c);

const AI_SUGGESTIONS_UNAVAILABLE_MESSAGE =
  "AI suggestions are not available yet. Local checklist completed.";

function createEmptyActionData(error?: string): ActionData {
  return {
    error,
    product: null,
    checklist: [],
    summary: null,
    aiSuggestionsAvailable: false,
    aiSuggestions: null,
    aiError: null,
  };
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);

  return null;
};

function cleanText(value: string | null | undefined) {
  return (value ?? "").trim();
}

function stripHtml(value: string) {
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeProductLookup(rawValue: string): ProductLookup | null {
  const value = rawValue.trim();

  if (!value) {
    return null;
  }

  if (value.startsWith("gid://shopify/Product/")) {
    return { kind: "gid", value };
  }

  if (/^\d+$/.test(value)) {
    return { kind: "gid", value: `gid://shopify/Product/${value}` };
  }

  return { kind: "handle", value };
}

function buildProductSelection(includeCategory: boolean) {
  const lines = [
    "id",
    "title",
    "handle",
    "descriptionHtml",
    "tags",
    "productType",
    "vendor",
    includeCategory ? "category { name fullName }" : null,
    "seo {",
    "  title",
    "  description",
    "}",
    "featuredImage {",
    "  url",
    "  altText",
    "}",
    "images(first: 10) {",
    "  nodes {",
    "    url",
    "    altText",
    "  }",
    "}",
    "metafields(first: 20) {",
    "  nodes {",
    "    namespace",
    "    key",
    "    value",
    "    type",
    "  }",
    "}",
  ].filter((line): line is string => Boolean(line));

  return lines.map((line) => `        ${line}`).join("\n");
}

function buildProductNodeQuery(includeCategory: boolean) {
  return `#graphql
    query ProductChecklistById($id: ID!) {
      node(id: $id) {
        ... on Product {
${buildProductSelection(includeCategory)}
        }
      }
    }`;
}

function buildProductHandleQuery(includeCategory: boolean) {
  return `#graphql
    query ProductChecklistByHandle($handle: String!) {
      productByHandle(handle: $handle) {
${buildProductSelection(includeCategory)}
      }
    }`;
}

function hasCategoryFieldError(errors: GraphQLErrorLike[]) {
  return errors.some((error) => {
    const message = error.message || "";

    return (
      /category/i.test(message) &&
      /(Cannot query field|doesn't exist|does not exist|Unknown field)/i.test(
        message,
      )
    );
  });
}

function joinGraphQLErrors(errors: GraphQLErrorLike[]) {
  return errors
    .map((error) => error.message?.trim())
    .filter(Boolean)
    .join(" ");
}

function dedupeImages(featuredImage: ProductImage | null, images: ProductImage[]) {
  const result: ProductImage[] = [];
  const seen = new Set<string>();

  for (const image of [featuredImage, ...images]) {
    if (!image || seen.has(image.url)) {
      continue;
    }

    seen.add(image.url);
    result.push(image);
  }

  return result;
}

function normalizeProductSnapshot(product: GraphQLProductNode): ProductSnapshot {
  const featuredImage = product.featuredImage?.url
    ? {
        url: product.featuredImage.url,
        altText: cleanText(product.featuredImage.altText) || null,
      }
    : null;

  const galleryImages: ProductImage[] = [];
  for (const image of product.images?.nodes ?? []) {
    if (!image?.url) {
      continue;
    }

    galleryImages.push({
      url: image.url,
      altText: cleanText(image.altText) || null,
    });
  }

  const metafields: ProductMetafield[] = [];
  for (const field of product.metafields?.nodes ?? []) {
    if (!field?.namespace || !field?.key) {
      continue;
    }

    metafields.push({
      namespace: cleanText(field.namespace),
      key: cleanText(field.key),
      value: cleanText(field.value),
      type: cleanText(field.type),
    });
  }

  return {
    id: product.id,
    title: cleanText(product.title),
    handle: cleanText(product.handle),
    descriptionHtml: cleanText(product.descriptionHtml),
    tags: (product.tags ?? []).map((tag) => tag.trim()).filter(Boolean),
    productType: cleanText(product.productType),
    vendor: cleanText(product.vendor),
    category: product.category
      ? {
          name: cleanText(product.category.name),
          fullName: cleanText(product.category.fullName),
        }
      : null,
    seo: {
      title: cleanText(product.seo?.title),
      description: cleanText(product.seo?.description),
    },
    featuredImage,
    images: dedupeImages(featuredImage, galleryImages),
    metafields,
  };
}

function buildChecklist(product: ProductSnapshot): ChecklistItem[] {
  const plainDescription = stripHtml(product.descriptionHtml);
  const images = product.images;
  const hasImages = images.length > 0;
  const hasFaqMetafield = product.metafields.some((field) =>
    field.key.toLowerCase().includes("faq"),
  );

  return [
    {
      key: "title",
      label: "Title",
      passed: product.title.length >= 5,
      severity: "high",
      message:
        product.title.length >= 5
          ? "Title looks good."
          : "Title is missing or shorter than 5 characters.",
    },
    {
      key: "description",
      label: "Description",
      passed: plainDescription.length >= 80,
      severity: "high",
      message:
        plainDescription.length >= 80
          ? "Description has enough plain text."
          : "Description is missing or shorter than 80 plain-text characters.",
    },
    {
      key: "seo_title",
      label: "SEO title",
      passed: product.seo.title.length > 0,
      severity: "medium",
      message:
        product.seo.title.length > 0
          ? "SEO title is present."
          : "SEO title is missing.",
    },
    {
      key: "seo_description",
      label: "SEO description",
      passed: product.seo.description.length > 0,
      severity: "high",
      message:
        product.seo.description.length > 0
          ? "SEO description is present."
          : "SEO description is missing.",
    },
    {
      key: "tags",
      label: "Tags",
      passed: product.tags.length >= 3,
      severity: "medium",
      message:
        product.tags.length >= 3
          ? "Enough tags are present."
          : "Add at least 3 tags.",
    },
    {
      key: "product_type_category",
      label: "Product type or category",
      passed:
        product.productType.length > 0 ||
        Boolean(product.category?.name || product.category?.fullName),
      severity: "medium",
      message:
        product.productType.length > 0 ||
        Boolean(product.category?.name || product.category?.fullName)
          ? "Product type or category is present."
          : "Product type and category are both missing.",
    },
    {
      key: "images",
      label: "Images",
      passed: hasImages,
      severity: "high",
      message: hasImages
        ? "At least one product image is present."
        : "Add at least one product image.",
    },
    {
      key: "image_alt_text",
      label: "Image alt text",
      passed: !hasImages || images.every((image) => cleanText(image.altText).length > 0),
      severity: "medium",
      message: !hasImages
        ? "No images were found to validate alt text."
        : images.every((image) => cleanText(image.altText).length > 0)
          ? "All available images have alt text."
          : "One or more image alt texts are missing.",
    },
    {
      key: "faq",
      label: "FAQ",
      passed: hasFaqMetafield,
      severity: "low",
      message: hasFaqMetafield
        ? "FAQ metafield is present."
        : "FAQ metafield is missing.",
    },
  ];
}

function buildSummary(checklist: ChecklistItem[]): Summary {
  const passed = checklist.filter((item) => item.passed).length;
  const missing = checklist.length - passed;
  const severityRank: Record<Severity, number> = {
    low: 1,
    medium: 2,
    high: 3,
  };

  const riskLevel = checklist.reduce<Severity>((current, item) => {
    if (item.passed) {
      return current;
    }

    return severityRank[item.severity] > severityRank[current]
      ? item.severity
      : current;
  }, "low");

  return {
    total: checklist.length,
    passed,
    missing,
    riskLevel,
  };
}

function formatAiSuggestions(value: unknown) {
  if (typeof value === "string") {
    return value;
  }

  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;

    if (typeof record.content === "string") {
      return record.content;
    }

    if (typeof record.message === "string") {
      return record.message;
    }

    if (typeof record.text === "string") {
      return record.text;
    }

    if (Array.isArray(record.suggestions)) {
      return JSON.stringify(record.suggestions, null, 2);
    }
  }

  return JSON.stringify(value, null, 2);
}

function parseAiGatewayOutput(payload: unknown) {
  if (!payload || typeof payload !== "object") {
    throw new Error("Invalid AI gateway response.");
  }

  const wrapped = payload as AiGatewayResponse;

  if (wrapped.ok !== true) {
    throw new Error("AI gateway returned an unsuccessful response.");
  }

  const output = wrapped.output;

  if (output == null || output === "") {
    throw new Error("AI gateway response missing output.");
  }

  if (typeof output === "string") {
    try {
      return JSON.parse(output);
    } catch {
      return output;
    }
  }

  return output;
}

async function fetchProductSnapshot(admin: AdminClient, lookup: ProductLookup) {
  for (const includeCategory of [true, false]) {
    const query =
      lookup.kind === "gid"
        ? buildProductNodeQuery(includeCategory)
        : buildProductHandleQuery(includeCategory);

    const response = await admin.graphql(query, {
      variables:
        lookup.kind === "gid"
          ? { id: lookup.value }
          : { handle: lookup.value },
    });

    const payload = (await response.json()) as {
      data?: {
        node?: GraphQLProductNode | null;
        productByHandle?: GraphQLProductNode | null;
      };
      errors?: GraphQLErrorLike[];
    };

    if (payload.errors?.length) {
      if (includeCategory && hasCategoryFieldError(payload.errors)) {
        continue;
      }

      return {
        product: null,
        error:
          joinGraphQLErrors(payload.errors) ||
          "Shopify Admin GraphQL query failed.",
      };
    }

    const product =
      lookup.kind === "gid"
        ? payload.data?.node ?? null
        : payload.data?.productByHandle ?? null;

    if (!product) {
      return {
        product: null,
        error: "Product not found.",
      };
    }

    return {
      product: normalizeProductSnapshot(product),
      error: null,
    };
  }

  return {
    product: null,
    error: "Product not found.",
  };
}

async function callAiGateway(payload: {
  task: "product_checklist";
  product: ProductSnapshot;
  checklist: ChecklistItem[];
}) {
  const endpoint = new URL(
    `/api/prod/shopify/${APP_NAME}/ai/text`,
    getBackendProdBaseUrl(),
  ).toString();

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  const responseText = await response.text();

  if (!response.ok) {
    throw new Error(`AI request failed (${response.status})`);
  }

  if (!responseText.trim()) {
    throw new Error("AI response was empty.");
  }

  const payloadData = JSON.parse(responseText) as unknown;

  return parseAiGatewayOutput(payloadData);
}

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);
  const formData = await request.formData();
  const rawInput = String(formData.get("productInput") ?? "").trim();

  if (!rawInput) {
    return createEmptyActionData(
      "Enter a Shopify product gid, numeric id, or handle.",
    );
  }

  const lookup = normalizeProductLookup(rawInput);

  if (!lookup) {
    return createEmptyActionData(
      "Enter a Shopify product gid, numeric id, or handle.",
    );
  }

  const snapshotResult = await fetchProductSnapshot(admin, lookup);

  if (!snapshotResult.product) {
    return {
      ...createEmptyActionData(snapshotResult.error ?? "Product not found."),
      error: snapshotResult.error ?? "Product not found.",
    };
  }

  const product = snapshotResult.product;
  const checklist = buildChecklist(product);
  const summary = buildSummary(checklist);

  try {
    const aiSuggestions = await callAiGateway({
      task: "product_checklist",
      product,
      checklist,
    });

    return {
      product,
      checklist,
      summary,
      aiSuggestionsAvailable: true,
      aiSuggestions,
      aiError: null,
    };
  } catch {
    return {
      product,
      checklist,
      summary,
      aiSuggestionsAvailable: false,
      aiSuggestions: null,
      aiError: AI_SUGGESTIONS_UNAVAILABLE_MESSAGE,
    };
  }
};

function getChecklistIcon(item: ChecklistItem) {
  if (item.passed) {
    return PASS_ICON;
  }

  return item.severity === "high" ? FAIL_ICON : WARN_ICON;
}

export default function Index() {
  const fetcher = useFetcher<typeof action>();
  const [productInput, setProductInput] = useState("");
  const result = fetcher.data;
  const isSubmitting = fetcher.state !== "idle";

  return (
    <s-page heading="Product Checklist AI">
      <s-section heading="Check a product">
        <fetcher.Form method="post">
          <div style={{ display: "grid", gap: "12px", maxWidth: "720px" }}>
            <s-text-field
              name="productInput"
              label="Product identifier"
              details="Enter a Shopify product gid, numeric product id, or product handle."
              value={productInput}
              onChange={(event) => setProductInput(event.currentTarget.value)}
              autocomplete="off"
              error={result?.error}
            ></s-text-field>
            <s-button type="submit" {...(isSubmitting ? { loading: true } : {})}>
              Check Product
            </s-button>
          </div>
        </fetcher.Form>
      </s-section>

      {result?.product ? (
        <s-section heading="Product snapshot">
          <div
            style={{
              display: "grid",
              gap: "8px",
              maxWidth: "720px",
            }}
          >
            <div>
              <strong>Title:</strong> {result.product.title}
            </div>
            <div>
              <strong>Handle:</strong> {result.product.handle}
            </div>
            <div>
              <strong>ID:</strong> {result.product.id}
            </div>
            <div>
              <strong>Vendor:</strong> {result.product.vendor || "-"}
            </div>
            <div>
              <strong>Product type:</strong> {result.product.productType || "-"}
            </div>
            <div>
              <strong>Category:</strong>{" "}
              {result.product.category?.fullName ||
                result.product.category?.name ||
                "-"}
            </div>
            <div>
              <strong>Tags:</strong>{" "}
              {result.product.tags.length > 0
                ? result.product.tags.join(", ")
                : "-"}
            </div>
          </div>
        </s-section>
      ) : null}

      {result?.summary ? (
        <s-section heading="Summary">
          <div style={{ display: "grid", gap: "8px", maxWidth: "720px" }}>
            <div>
              <strong>Passed:</strong> {result.summary.passed} /{" "}
              {result.summary.total}
            </div>
            <div>
              <strong>Missing:</strong> {result.summary.missing}
            </div>
            <div>
              <strong>Risk level:</strong> {result.summary.riskLevel}
            </div>
          </div>
        </s-section>
      ) : null}

      {result?.checklist?.length ? (
        <s-section heading="Checklist">
          <div style={{ display: "grid", gap: "12px", maxWidth: "720px" }}>
            {result.checklist.map((item) => (
              <div
                key={item.key}
                style={{
                  border: "1px solid rgba(0, 0, 0, 0.12)",
                  borderRadius: "12px",
                  padding: "12px",
                  display: "grid",
                  gap: "6px",
                }}
              >
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                  <strong>
                    {getChecklistIcon(item)} {item.label}
                  </strong>
                  <span>severity: {item.severity}</span>
                </div>
                <div>{item.message}</div>
              </div>
            ))}
          </div>
        </s-section>
      ) : null}

      {result?.product ? (
        <s-section heading="AI Suggestions">
          {result.aiSuggestionsAvailable ? (
            <div style={{ display: "grid", gap: "12px", maxWidth: "720px" }}>
              <pre
                style={{
                  margin: 0,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}
              >
                <code>{formatAiSuggestions(result.aiSuggestions)}</code>
              </pre>
            </div>
          ) : (
            <div style={{ display: "grid", gap: "8px", maxWidth: "720px" }}>
              <div>{AI_SUGGESTIONS_UNAVAILABLE_MESSAGE}</div>
              {result.aiError ? <div>{result.aiError}</div> : null}
            </div>
          )}
        </s-section>
      ) : null}
    </s-page>
  );
}
