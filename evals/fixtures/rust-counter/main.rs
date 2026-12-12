use std::collections::HashMap;

/// 词频统计：忽略大小写与标点。
#[derive(Debug, Default, Clone)]
pub struct Counter<'a> {
    text: &'a str,
    counts: HashMap<String, usize>,
}

impl<'a> Counter<'a> {
    pub fn new(text: &'a str) -> Self {
        Self { text, counts: HashMap::new() }
    }

    pub fn tally(mut self) -> Vec<(String, usize)> {
        for word in self.text.split(|c: char| !c.is_alphanumeric()) {
            if word.is_empty() { continue; }
            *self.counts.entry(word.to_lowercase()).or_insert(0) += 1;
        }
        let mut pairs: Vec<_> = self.counts.into_iter().collect();
        pairs.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        pairs
    }
}

fn main() {
    let raw = r#"Hello, hello! world."#;
    let top = Counter::new(raw).tally();
    println!("{top:#?}");
}