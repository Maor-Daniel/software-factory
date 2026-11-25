import { useEffect, useState } from "react";
import { fetchBlob } from "./api";

/** A picture from the API, as a local address that an <img> can use. It is released when the picture changes or the component goes away. */
export function useBlobUrl(path: string | null): { url: string | null; failed: boolean } {
  const [state, setState] = useState<{ url: string | null; failed: boolean }>({ url: null, failed: false });
  useEffect(() => {
    setState({ url: null, failed: false });
    if (!path) return;
    let gone = false;
    let objectUrl: string | null = null;
    const controller = new AbortController();
    fetchBlob(path, controller.signal)
      .then((blob) => {
        if (gone) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, failed: false });
      })
      .catch(() => {
        if (!gone) setState({ url: null, failed: true });
      });
    return () => {
      gone = true;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [path]);
  return state;
}
