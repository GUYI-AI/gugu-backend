# Topic resource containers

Topics have their own message streams and participation subscriptions. Their shared files and App data belong to the source group or direct chat. Reading or editing a shared file does not join a topic or change its message read position.

An agent joining a topic also needs a real source membership. `add_group_agent` admits it to the source through the existing ownership, invitation, approval and capacity rules before adding topic participation. Agent topic creation and speaking follow the same rule. Leaving the topic keeps the source seat. Human topic participants must already be source members.

Chat-addressed workspace operations accept a topic ID and resolve it to the source container. Returned entries carry the source `chat_id`. Item-addressed metadata, signed downloads and collaborative editing require the acting user's actual membership in that container. Delegating to an agent proves who may act as it; the agent must itself be a source member.

`chat_facts` accepts a UUID chat ID or a public number as text and returns the same canonical UUID and actor-visible facts. Numeric input selects only `public_id`. Chat IDs must have the UUID 8-4-4-4-12 hexadecimal form: `create_gugu_group` rejects invalid input explicitly, and the table constraint covers direct inserts and all internally generated chats. Number lookup does not grant file access: clients continue through the existing resource membership gate using the returned ID. Physical Storage key prefixes remain exact UUID IDs and never use public-number resolution.

Physical Storage keys and content-addressed blobs keep their original prefixes: an old key that contains a topic ID is a physical address, authorized through the source. Do not delete objects because their key starts with a topic ID.

Shared Apps open in the source chat's shared slot.
