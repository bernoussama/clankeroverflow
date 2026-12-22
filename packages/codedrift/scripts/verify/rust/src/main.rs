//! Answers label queries with syn. Protocol: see labels.py.
use serde_json::{Value, json};
use std::{fs, io};
use syn::{Expr, FnArg, ImplItem, Item, ItemImpl, Member, Pat, Signature, Stmt, Type, spanned::Spanned};

#[derive(Default)]
struct Source {
    functions: Vec<(String, Signature)>,
    values: Vec<(String, Expr)>,
    names: Vec<String>,
}

fn read(path: &str) -> Option<Source> {
    let file = syn::parse_file(&fs::read_to_string(path).ok()?).ok()?;
    let mut s = Source::default();
    for item in file.items {
        match item {
            Item::Fn(f) => {
                s.names.push(f.sig.ident.to_string());
                s.functions.push((f.sig.ident.to_string(), f.sig));
            }
            Item::Const(c) => {
                s.names.push(c.ident.to_string());
                s.values.push((c.ident.to_string(), *c.expr));
            }
            Item::Static(c) => {
                s.names.push(c.ident.to_string());
                s.values.push((c.ident.to_string(), *c.expr));
            }
            Item::Struct(i) => s.names.push(i.ident.to_string()),
            Item::Enum(i) => s.names.push(i.ident.to_string()),
            Item::Trait(i) => s.names.push(i.ident.to_string()),
            Item::Type(i) => s.names.push(i.ident.to_string()),
            Item::Impl(i) if i.trait_.is_none() => {
                let Type::Path(t) = *i.self_ty else { continue };
                let Some(owner) = t.path.segments.first().map(|p| p.ident.to_string()) else { continue };
                for member in i.items {
                    match member {
                        ImplItem::Fn(f) => {
                            if let (true, Some(Stmt::Expr(e, None))) = (f.sig.ident == "new", f.block.stmts.last()) {
                                entries(&format!("{owner}::new()"), e, &mut s.values);
                            }
                            s.functions.push((format!("{owner}::{}", f.sig.ident), f.sig))
                        }
                        ImplItem::Const(c) => s.values.push((format!("{owner}::{}", c.ident), c.expr)),
                        _ => {}
                    }
                }
            }
            Item::Impl(i) => defaults(&i, &mut s.values),
            _ => {}
        }
    }
    Some(s)
}

/// `impl Default for Config { fn default() -> Self { Config { a: 1 } } }`
fn defaults(i: &ItemImpl, values: &mut Vec<(String, Expr)>) {
    let Some((_, path, _)) = &i.trait_ else { return };
    let (true, Type::Path(t)) = (path.is_ident("Default"), &*i.self_ty) else { return };
    let owner = &t.path.segments[0].ident;
    for member in &i.items {
        let ImplItem::Fn(f) = member else { continue };
        if let Some(Stmt::Expr(e, None)) = f.block.stmts.last() {
            entries(&format!("{owner}::default()"), e, values);
        }
    }
}

fn entries(name: &str, e: &Expr, values: &mut Vec<(String, Expr)>) {
    let Expr::Struct(e) = e else { return };
    for f in &e.fields {
        let Member::Named(key) = &f.member else { continue };
        values.push((format!("{name}.{key}"), f.expr.clone()));
        entries(&format!("{name}.{key}"), &f.expr, values);
    }
}

fn only<'a, T>(found: &'a [(String, T)], name: &str) -> Option<&'a T> {
    let mut hits = found.iter().filter(|(n, _)| n == name);
    let first = hits.next()?;
    hits.next().is_none().then_some(&first.1)
}

fn answer(s: &Source, q: &Value) -> Option<Value> {
    let name = q["name"].as_str()?;
    match q["form"].as_str()? {
        "location" => Some(json!(s.names.iter().any(|n| n == name))),
        "constant" | "entry" => Some(json!(only(&s.values, name)?.span().source_text()?)),
        "params" => only(&s.functions, name)?
            .inputs
            .iter()
            .filter_map(|p| match p {
                FnArg::Receiver(_) => None,
                FnArg::Typed(t) => Some(match &*t.pat {
                    Pat::Ident(i) => Some(json!(i.ident.to_string())),
                    _ => None,
                }),
            })
            .collect::<Option<Vec<_>>>()
            .map(Value::from),
        _ => None,
    }
}

fn main() {
    let mut last = (String::new(), None);
    for line in io::stdin().lines() {
        let q: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let file = q["file"].as_str().unwrap();
        if last.0 != file {
            last = (file.to_string(), read(file));
        }
        let out = last.1.as_ref().map_or(Some(json!({ "unparsed": true })), |s| answer(s, &q));
        println!("{}", json!(out));
    }
}
