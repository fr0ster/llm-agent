export type QdrantCondition =
  | { key: string; match: { value: string | number | boolean } }
  | { key: string; range: { gt: number } | { gte: number } }
  | {
      key: string;
      range: { gt?: string; gte?: string; lt?: string; lte?: string };
    }
  | { has_id: Array<string | number> }
  | { is_empty: { key: string } }
  | QdrantFilter;

export interface QdrantFilter {
  must?: QdrantCondition[];
  should?: QdrantCondition[];
  must_not?: QdrantCondition[];
}
