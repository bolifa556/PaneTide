// SPDX-License-Identifier: EUPL-1.2
// Loopback mailbox fixture. Exercise the real client handshake, grouping
// and endpoint ticket serialization without involving the public service.
use async_tungstenite::{accept_async, tungstenite::Message};
use futures_lite::StreamExt;
use serde_json::Value;
use tokio::sync::mpsc;

async fn client(
    stream: async_net::TcpStream,
    tx: mpsc::Sender<String>,
    mut rx: mpsc::Receiver<String>,
) -> Result<()> {
    let mut connection = accept_async(stream).await?;
    connection
        .send(Message::text(
            json!({"type":"welcome","welcome":{}}).to_string(),
        ))
        .await?;
    let mut side = String::new();
    let mut mailbox = false;
    loop {
        let text = tokio::select! {
            input=connection.next()=>{
                let Some(msg)=input else{break};
                let msg=msg?;
                if !msg.is_text(){break}
                msg.into_text()?
            },
            Some(data)=rx.recv(),if mailbox=>{
                connection.send(Message::text(data)).await?;
                continue
            }
        };
        let obj: Value = serde_json::from_str(&text)?;
        assert!(!text.contains("NRZT-F74M"));
        connection.send(Message::text(r#"{"type":"ack"}"#)).await?;
        let reply = match obj["type"].as_str().unwrap() {
            "bind" => {
                side = obj["side"].as_str().unwrap().into();
                continue;
            }
            "claim" => {
                assert_eq!(obj["nameplate"], "3124");
                json!({"type":"claimed","mailbox":"test-pair"})
            }
            "open" => {
                mailbox = true;
                continue;
            }
            "add" => {
                let _=tx.send(json!({"type":"message","side":side,"phase":obj["phase"],"body":obj["body"]}).to_string()).await;
                continue;
            }
            "release" => json!({"type":"released"}),
            "close" => json!({"type":"closed"}),
            _ => bail!("unexpected message"),
        };
        connection.send(Message::text(reply.to_string())).await?;
        if obj["type"] == "close" {
            break;
        }
    }
    Ok(())
}

#[tokio::test]
async fn exchange_only_encrypted_endpoint_tickets() {
    let listener = async_net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("ws://{}/v1", listener.local_addr().unwrap());
    let (send_a, recv_a) = mpsc::channel(12);
    let (send_b, recv_b) = mpsc::channel(12);
    let server = tokio::spawn(async move {
        let first = listener.accept().await.unwrap().0;
        let a = tokio::spawn(client(first, send_b, recv_a));
        let second = listener.accept().await.unwrap().0;
        let b = tokio::spawn(client(second, send_a, recv_b));
        a.await.unwrap().unwrap();
        b.await.unwrap().unwrap();
    });
    let (left, _) = host(None).await;
    let (right, _) = host(None).await;
    let offer = Pair {
        offer: true,
        code: "3124-NRZT-F74M".into(),
    };
    let join = Pair {
        offer: false,
        code: offer.code.clone(),
    };
    let (a, b) = timeout(Duration::from_secs(16), async {
        tokio::join!(
            rendezvous(&left.endpoint, &offer, &url),
            rendezvous(&right.endpoint, &join, &url)
        )
    })
    .await
    .unwrap();
    assert_eq!(a.unwrap().id, right.endpoint.id());
    assert_eq!(b.unwrap().id, left.endpoint.id());
    timeout(Duration::from_secs(3), server)
        .await
        .unwrap()
        .unwrap();
    tokio::join!(left.endpoint.close(), right.endpoint.close());
}
