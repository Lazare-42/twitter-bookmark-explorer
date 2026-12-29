import { amazonSearchLink } from "@/lib/data";
import { aggregatedBooks, bookRecs } from "@/lib/store";
import FilteredTweetList from "@/components/FilteredTweetList";
import SmartLink from "@/components/SmartLink";

export const dynamic = "force-dynamic";

export default function BooksPage() {
  const books = aggregatedBooks();
  const recs = bookRecs();
  return (
    <main>
      <h2 className="page-title">📚 Books</h2>
      <p className="page-sub">
        {books.length} distinct books extracted from {recs.length} bookmarked tweets (titles read
        from text and cover photos).
      </p>

      <div className="table-scroll">
      <table className="book-table">
        <thead>
          <tr>
            <th>Title</th>
            <th>Author</th>
            <th>Mentions</th>
            <th>Source tweets</th>
          </tr>
        </thead>
        <tbody>
          {books.map((bk, i) => (
            <tr key={i}>
              <td className="title">
                <SmartLink
                  href={bk.link || amazonSearchLink(bk)}
                  title={bk.link ? "Purchase link from tweet" : "Search on amazon.fr"}
                >
                  {bk.title} <span className="buy">🛒</span>
                </SmartLink>
              </td>
              <td className="author">{bk.author || "—"}</td>
              <td className="n">{bk.count}</td>
              <td>
                {bk.tweetIds.slice(0, 5).map((id, j) => (
                  <SmartLink key={id} className="src" href={`https://twitter.com/i/status/${id}`}>
                    [{j + 1}]
                  </SmartLink>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>

      <h3 className="section-title">All book-recommendation tweets</h3>
      <FilteredTweetList items={recs} />
    </main>
  );
}
