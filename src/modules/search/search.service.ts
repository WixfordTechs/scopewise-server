import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import {
    pendingKinds,
    searchLimit,
    searchPattern,
    visibleSections,
} from "@modules/search/search.sections.js";
import { search_results_limit, type SearchResponse } from "@modules/search/search.schemas.js";

/**
 * M4-T05 skeleton search.
 *
 * The section registry (`search.sections.ts`) owns what exists, who may see it and
 * the query; this service only runs the permitted sections in parallel and assembles
 * the envelope. Sections with no collection yet are reported as `pendingKinds` rather
 * than being invented, and a caller never learns about a section it may not read.
 */
export class SearchService {
    public async search(staff: AuthenticatedStaff, query: string): Promise<SearchResponse> {
        const pattern = searchPattern(query);
        const sections = visibleSections(staff.role).filter(
            (section) => section.search !== undefined,
        );

        const results = await Promise.all(
            sections.map(
                (section) => section.search?.(pattern, searchLimit) ?? Promise.resolve([]),
            ),
        );

        return {
            viewer: {
                id: staff.id,
                name: staff.name ?? null,
                role: staff.role,
            },
            query,
            entries: results.flat().slice(0, search_results_limit),
            pendingKinds: [...pendingKinds()],
        };
    }
}

export const searchService = new SearchService();
