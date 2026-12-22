import type { Metadata } from 'next';
import { Nav } from '../../nav';
import { PostStudio } from './post-studio';

export const metadata: Metadata = { title: 'Post · Social Media Studio' };

export default async function PostPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-8 px-6 py-12">
      <Nav />
      <PostStudio postId={id} />
    </main>
  );
}
