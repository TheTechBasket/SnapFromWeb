import type { APIRoute } from 'astro';
import { getGalleryIndex, selectGalleryImages } from '@/lib/gallery-index';
import { errorResponse, jsonResponse } from '@/lib/http';

export const GET: APIRoute = async ({ url }) => {
  try {
    const query = {
      page: Number(url.searchParams.get('page')) || 1,
      pageSize: Number(url.searchParams.get('pageSize')) || 12,
      domain: url.searchParams.get('domain'),
    };

    // O(1) per request: the index is cached and invalidated on new captures.
    const index = await getGalleryIndex();
    const { images, total, page, pageSize } = selectGalleryImages(index, query);

    return jsonResponse({ success: true, data: { images, total, page, pageSize } });
  } catch (error) {
    console.error('Gallery error:', error);
    return errorResponse({
      status: 500,
      code: 'internal_error',
      error: 'Failed to load gallery',
      data: { images: [], total: 0, page: 1, pageSize: 12 },
    });
  }
};
