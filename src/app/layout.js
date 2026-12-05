import './globals.css';

export const metadata = {
  title: 'Blog Farm',
  description: 'Drafts, reviews and publishing for every business blog',
  robots: { index: false, follow: false },
};

export const viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: '#0e9f6e',
};

export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
