//! MCP elicitation shared by the three adapters. The original schema
//! stays beside the native request, never in the transcript. Resolve display
//! labels back to their exact values and validate before acknowledging.
use std::collections::HashSet;

use serde_json::{json, Map, Value};
use weft_proto::{Choice, Delivery, ItemBody, Question};

use super::{AgentEvent, Events};

pub(super) const CLOSED: &str =
    "The request ended before your reply arrived. Check the conversation and retry.";
pub(super) const INVALID: &str = "Check the form values and try again.";
pub(super) const UNSUPPORTED: &str =
    "This form cannot be displayed safely. The request was declined.";

pub(crate) fn follow_up(questions: &[Question], answers: &[String]) -> String {
    let mut text = "Answers to your questions:".to_owned();
    for (question, answer) in questions.iter().zip(answers) {
        text.push_str(&format!("\n{}\n{answer}", question.text));
    }
    text
}

pub(super) struct Form {
    fields: Vec<Field>,
    site: Option<String>,
}

struct Field {
    key: String,
    schema: Value,
    options: Vec<(String, Value)>,
    required: bool,
}

pub(super) fn decline() -> Value {
    json!({"action": "decline"})
}

impl Form {
    pub(super) fn read(params: &Value, id: &str, events: &Events) -> Option<(Self, ItemBody)> {
        if params["mode"] == "url" {
            let raw = params["url"].as_str()?;
            if raw.len() > 8192
                || raw
                    .chars()
                    .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
            {
                return None;
            }
            let url = reqwest::Url::parse(raw).ok()?;
            if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            let site = url.origin().ascii_serialization();
            let question = Question {
                site: Some(site.clone()),
                header: "MCP".into(),
                text: site.clone(),
                options: vec![Choice {
                    label: site.clone(),
                    description: String::new(),
                }],
                multi: false,
                secret: false,
                optional: false,
                restricted: true,
            };
            // Even the message may contain the sign-in query string.
            events
                .send(AgentEvent::Authorization {
                    id: id.into(),
                    url: url.into(),
                })
                .ok()?;
            return Some((
                Self {
                    fields: vec![],
                    site: Some(site),
                },
                ItemBody::Question {
                    delivery: Delivery::Blocking,
                    prompt: String::new(),
                    questions: vec![question],
                    answers: None,
                },
            ));
        }
        if !matches!(
            params.get("mode").and_then(Value::as_str),
            None | Some("form" | "openai/form" | "openaiForm")
        ) {
            return None;
        }
        let schema = params
            .get("requestedSchema")
            .unwrap_or(&params["requested_schema"]);
        let properties = schema["properties"].as_object()?;
        if properties.is_empty() || properties.len() > 32 {
            return None;
        }
        let required = schema["required"]
            .as_array()
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        if required
            .iter()
            .any(|key| key.as_str().is_none_or(|k| !properties.contains_key(k)))
        {
            return None;
        }
        let mut fields = Vec::new();
        let mut questions = Vec::new();
        for (key, prop) in properties {
            let kind = prop["type"].as_str()?;
            let multi = kind == "array";
            let one = if multi { &prop["items"] } else { prop };
            let mut options = Vec::new();
            match kind {
                "boolean" => {
                    options.extend([("true".into(), json!(true)), ("false".into(), json!(false))])
                }
                "integer" | "number" | "string" | "array" => {
                    if let Some(list) = one["oneOf"].as_array().or_else(|| one["anyOf"].as_array())
                    {
                        for option in list {
                            let value = option["const"].as_str()?;
                            options.push((
                                option["title"].as_str().unwrap_or(value).to_owned(),
                                json!(value),
                            ));
                        }
                    } else if let Some(list) = one["enum"].as_array() {
                        for (at, option) in list.iter().enumerate() {
                            let value = option.as_str()?;
                            options.push((
                                one["enumNames"][at].as_str().unwrap_or(value).to_owned(),
                                json!(value),
                            ));
                        }
                    }
                }
                _ => return None,
            }
            let mut seen = HashSet::new();
            if (multi && options.is_empty())
                || options.len() > 256
                || options
                    .iter()
                    .any(|(label, _)| label.is_empty() || !seen.insert(label))
            {
                return None;
            }
            let required = required.iter().any(|k| k.as_str() == Some(key));
            let title = prop["title"].as_str().unwrap_or(key);
            let description = prop["description"].as_str().unwrap_or("");
            let secret = super::secret(prop)
                || super::secret(one)
                || super::secret(schema)
                || super::secret(params);
            if secret && !options.is_empty() {
                return None;
            }
            questions.push(Question {
                site: None,
                header: if description.is_empty() {
                    String::new()
                } else {
                    title.to_owned()
                },
                text: {
                    let text = if description.is_empty() {
                        title
                    } else {
                        description
                    };
                    match one["format"].as_str() {
                        Some(format @ ("date" | "date-time" | "email" | "uri")) => {
                            format!("{text} ({format})")
                        }
                        _ => text.to_owned(),
                    }
                },
                options: options
                    .iter()
                    .map(|(label, _)| Choice {
                        label: label.clone(),
                        description: String::new(),
                    })
                    .collect(),
                multi,
                restricted: !options.is_empty(),
                optional: !required,
                secret,
            });
            fields.push(Field {
                key: key.clone(),
                schema: prop.clone(),
                options,
                required,
            });
        }
        Some((
            Self { fields, site: None },
            ItemBody::Question {
                delivery: Delivery::Blocking,
                prompt: params["message"].as_str().unwrap_or("").to_owned(),
                questions,
                answers: None,
            },
        ))
    }

    pub(super) fn reply(&self, answers: &[String]) -> Option<Value> {
        if answers.is_empty() {
            return Some(decline());
        }
        if let Some(site) = &self.site {
            return (answers == std::slice::from_ref(site)).then(|| json!({"action":"accept"}));
        }
        if self.fields.len() != answers.len() {
            return None;
        }
        let mut content = Map::new();
        for (field, answer) in self.fields.iter().zip(answers) {
            if answer.is_empty() && !field.required {
                continue;
            }
            content.insert(field.key.clone(), field.parse(answer)?);
        }
        Some(json!({"action": "accept", "content": content}))
    }
}

impl Field {
    fn parse(&self, answer: &str) -> Option<Value> {
        let schema = &self.schema;
        let within = |n: f64, min: &str, max: &str| {
            schema[min].as_f64().is_none_or(|m| n >= m)
                && schema[max].as_f64().is_none_or(|m| n <= m)
        };
        let lookup = |label: &str| {
            self.options
                .iter()
                .find(|x| x.0 == label)
                .map(|x| x.1.clone())
        };
        match schema["type"].as_str()? {
            "array" => {
                let labels: Vec<String> = serde_json::from_str(answer).ok()?;
                let unique: HashSet<_> = labels.iter().collect();
                if unique.len() != labels.len()
                    || !within(labels.len() as f64, "minItems", "maxItems")
                {
                    return None;
                }
                labels
                    .iter()
                    .map(|s| {
                        let v = lookup(s)?;
                        valid_text(&schema["items"], v.as_str()?).then_some(v)
                    })
                    .collect::<Option<Vec<_>>>()
                    .map(Value::Array)
            }
            "integer" | "number" => {
                let value: Value = serde_json::from_str(answer).ok()?;
                if schema["type"] == "integer" && !value.is_i64() && !value.is_u64() {
                    return None;
                }
                within(value.as_f64()?, "minimum", "maximum").then_some(value)
            }
            "boolean" => lookup(answer),
            "string" => {
                let value = if self.options.is_empty() {
                    json!(answer)
                } else {
                    lookup(answer)?
                };
                valid_text(schema, value.as_str()?).then_some(value)
            }
            _ => None,
        }
    }
}

fn valid_text(schema: &Value, text: &str) -> bool {
    let len = text.chars().count() as u64;
    if schema["minLength"].as_u64().is_some_and(|n| len < n)
        || schema["maxLength"].as_u64().is_some_and(|n| len > n)
    {
        return false;
    }
    match schema["format"].as_str() {
        Some("date") => {
            text.len() == 10
                && text
                    .parse::<toml::value::Datetime>()
                    .is_ok_and(|v| v.date.is_some())
        }
        Some("date-time") => {
            matches!(text.as_bytes().get(10), Some(b'T' | b't'))
                && text
                    .parse::<toml::value::Datetime>()
                    .is_ok_and(|v| v.time.and_then(|t| t.second).is_some() && v.offset.is_some())
        }
        Some("uri") => {
            !text.chars().any(|c| c.is_whitespace() || c.is_control())
                && reqwest::Url::parse(text).is_ok()
        }
        Some("email") => {
            text.len() <= 254
                && text.split_once('@').is_some_and(|(local, host)| {
                    (1..=64).contains(&local.len())
                        && local.split('.').all(|part| {
                            !part.is_empty()
                                && part.bytes().all(|b| {
                                    b.is_ascii_alphanumeric()
                                        || b"!#$%&'*+-/=?^_{|}~\x60".contains(&b)
                                })
                        })
                        && host.split('.').all(|s| {
                            (1..=63).contains(&s.len())
                                && !s.starts_with('-')
                                && !s.ends_with('-')
                                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                        })
                })
        }
        _ => true,
    }
}
