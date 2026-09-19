from fastapi import FastAPI

app = FastAPI()

@app.get("/users/{id}")
def get_user(id: str):
    return {"id": id}
