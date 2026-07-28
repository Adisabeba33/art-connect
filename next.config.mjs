/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // No remote image config on purpose. Artist images are still hot-linked from
  // the origin at this stage — a known shortcut, and §11 is right that it puts
  // load on someone else's hosting and breaks on their next redesign. The fix
  // is the image pipeline (download, resize, serve from our own CDN), not
  // pointing next/image at every host on the internet, which would make this
  // deployment an open image proxy for anyone who found the URL.
};

export default nextConfig;
