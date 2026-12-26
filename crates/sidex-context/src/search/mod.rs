pub mod bm25;
pub mod budget;
pub mod hybrid;

pub use budget::assemble_context;
pub use hybrid::{HybridSearcher, SearchResult};

/// Scoring uses approximate ratios, never the converted count for indexing.
#[expect(
    clippy::cast_precision_loss,
    reason = "Ranking does not require exact integer precision above 2^53"
)]
fn score_count(count: usize) -> f64 {
    count as f64
}
