'use client';

import { useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Cancel01Icon,
  Copy01Icon,
  Download01Icon,
  ExternalLinkIcon,
  Link01Icon,
  Maximize01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons';

interface GalleryImage {
  url: string;
  /** Small WebP preview; falls back to `url` when it cannot be generated. */
  thumbUrl?: string;
  originalUrl: string;
  domain: string;
  timestamp: number;
}

interface ScreenshotCardProps {
  image: GalleryImage;
  showDomain?: boolean;
}

const FOCUSABLE = 'a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function ScreenshotCard({ image, showDomain = true }: ScreenshotCardProps) {
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [thumbFailed, setThumbFailed] = useState(false);
  const [copied, setCopied] = useState<'url' | 'markdown' | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);

  const previewSrc = image.thumbUrl && !thumbFailed ? image.thumbUrl : image.url;

  // Close on Escape and keep Tab inside the dialog while it is open.
  useEffect(() => {
    if (!isFullscreen) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setIsFullscreen(false);
        return;
      }

      if (event.key !== 'Tab' || !dialogRef.current) return;

      const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusable.length === 0) return;

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;

      if (event.shiftKey && (active === first || !dialogRef.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();

    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isFullscreen]);

  // Returning focus to the card is what makes the modal usable by keyboard.
  useEffect(() => {
    if (!isFullscreen) openerRef.current?.focus({ preventScroll: true });
  }, [isFullscreen]);

  const close = () => setIsFullscreen(false);

  const copy = async (field: 'url' | 'markdown') => {
    const absolute = new URL(image.url, window.location.origin).toString();
    const value = field === 'url' ? absolute : `![Screenshot of ${image.domain}](${absolute})`;

    try {
      await navigator.clipboard.writeText(value);
      setCopied(field);
      window.setTimeout(() => setCopied(null), 1500);
    } catch (error) {
      console.error('Failed to copy:', error);
    }
  };

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const response = await fetch(image.url);
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${image.domain}-${new Date(image.timestamp).toISOString().split('T')[0]}.png`;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (error) {
      console.error('Failed to download image:', error);
    }
  };

  return (
    <>
      {/* Card */}
      <button
        ref={openerRef}
        type="button"
        aria-label={`View screenshot of ${image.domain}`}
        className="group w-full text-left rounded-xl border bg-card overflow-hidden cursor-pointer hover:shadow-lg hover:border-primary/30 transition-all duration-300 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        onClick={() => setIsFullscreen(true)}
      >
        <div className="aspect-video bg-muted relative overflow-hidden">
          <img
            src={previewSrc}
            alt={`Screenshot of ${image.domain}`}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
            loading="lazy"
            decoding="async"
            onError={() => setThumbFailed(true)}
          />
          {/* Hover overlay */}
          <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
            <div className="flex items-center gap-2 text-white text-sm font-medium">
              <HugeiconsIcon icon={Maximize01Icon} size={16} className="w-4 h-4" />
              View
            </div>
          </div>
        </div>
        {showDomain && (
          <div className="p-2.5">
            <p className="text-sm font-medium truncate">{image.domain}</p>
          </div>
        )}
      </button>

      {/* Fullscreen Modal */}
      {isFullscreen && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label={`Screenshot of ${image.domain}`}
          className="fixed inset-0 z-50 bg-black/90 flex items-center justify-center p-4"
          onClick={close}
        >
          {/* Controls */}
          <div className="absolute top-4 right-4 flex items-center gap-2 z-10">
            <a
              href={image.originalUrl}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              title="Visit website"
              aria-label={`Visit ${image.domain}`}
            >
              <HugeiconsIcon icon={ExternalLinkIcon} size={20} className="w-5 h-5" />
            </a>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void copy('url');
              }}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              title="Copy image URL"
              aria-label="Copy image URL"
            >
              {copied === 'url' ? (
                <HugeiconsIcon icon={Tick02Icon} size={20} className="w-5 h-5" />
              ) : (
                <HugeiconsIcon icon={Link01Icon} size={20} className="w-5 h-5" />
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void copy('markdown');
              }}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              title="Copy as Markdown"
              aria-label="Copy as Markdown"
            >
              {copied === 'markdown' ? (
                <HugeiconsIcon icon={Tick02Icon} size={20} className="w-5 h-5" />
              ) : (
                <HugeiconsIcon icon={Copy01Icon} size={20} className="w-5 h-5" />
              )}
            </button>
            <button
              type="button"
              onClick={handleDownload}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              title="Download screenshot"
              aria-label="Download screenshot"
            >
              <HugeiconsIcon icon={Download01Icon} size={20} className="w-5 h-5" />
            </button>
            <button
              type="button"
              onClick={close}
              className="p-2 rounded-full bg-white/10 hover:bg-white/20 text-white transition-colors"
              title="Close"
              aria-label="Close"
            >
              <HugeiconsIcon icon={Cancel01Icon} size={20} className="w-5 h-5" />
            </button>
          </div>

          {/* Image */}
          <img
            src={image.url}
            alt={`Screenshot of ${image.domain}`}
            className="max-w-full max-h-full object-contain rounded-lg"
            onClick={(e) => e.stopPropagation()}
          />

          {/* Info bar */}
          <div className="absolute bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full bg-white/10 backdrop-blur text-white text-sm">
            {image.domain}
          </div>
        </div>
      )}
    </>
  );
}
