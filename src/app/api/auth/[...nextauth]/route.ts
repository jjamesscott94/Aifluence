import NextAuth from "next-auth";
import GoogleProvider from "next-auth/providers/google";
import { NextRequest, NextResponse } from "next/server";
import { supabase } from "../../../lib/supabaseClient";
import { readBodyText } from "../../../lib/requestBody";

const handler = NextAuth({
  providers: [
    GoogleProvider({
      clientId: process.env.GOOGLE_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    }),
  ],
  events: {
    async signIn({ user }) {
      const { data, error } = await supabase
        .from('users')
        .select()
        .eq('email', user.email)
        .single();

      if (error || !data) {
        // User doesn't exist, so add them to the database
        const { error: insertError } = await supabase
          .from('users')
          .insert({
            email: user.email,
            name: user.name,
            image: user.image,
          });

        if (insertError) {
          console.error('Error adding user to database:', insertError);
        }
      }
    },
  },
});

async function POST(req: NextRequest, context: { params: { nextauth: string[] } }) {
  const result = await readBodyText(req);
  if (!result.ok) {
    return NextResponse.json({ message: result.message }, { status: result.status });
  }

  return handler(new NextRequest(req, { body: result.text }), context);
}

export { handler as GET, POST };

